/**
 * Handler HTTP MCP — utilisé par les routes Vercel `api/mcp.ts`,
 * `api/health.ts` et `api/health/internal.ts`, ainsi que par les smoke tests.
 *
 * Choix d'architecture :
 *
 * - Mode **stateless** : on instancie un `McpServer` + un transport
 *   `WebStandardStreamableHTTPServerTransport` à chaque requête. Aucune
 *   session conservée entre invocations — c'est le bon modèle pour des
 *   serverless functions (Vercel) où l'instance n'est pas garantie de
 *   survivre, et c'est cohérent avec un MCP en lecture seule sans état.
 *
 * - Mode **public-only** imposé par le registre des outils MCP.
 *
 * - **JSON response** activée (`enableJsonResponse: true`) : on évite de
 *   maintenir une connexion SSE longue durée, peu adaptée à un déploiement
 *   serverless. Cursor / Copilot acceptent les réponses JSON Streamable HTTP.
 *
 * - **Logs** : tout passe par `console.error` (stderr). On ne fuit jamais sur
 *   stdout, par cohérence avec la contrainte stdio existante.
 *
 * Hardening V1.2 :
 * - rate limiting (IP/min, global/min, outils lourds/h) appliqué **avant**
 *   l'auth pour limiter le brute-force ;
 * - timeout global par requête (`MCP_REQUEST_TIMEOUT_MS`) avec réponse JSON-RPC
 *   `-32030` propre ;
 * - timeout dédié aux outils lourds (`MCP_HEAVY_TOOL_TIMEOUT_MS`) ;
 * - CORS configurable via `MCP_CORS_ALLOWED_ORIGINS`, sans `Allow-Credentials` ;
 * - public health minimal, internal health protégé par Bearer.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { errorMessages, toolErrorCode } from "../utils/errors.js";
import { BodyTooLargeError, readBoundedText } from "../utils/readBoundedText.js";
import { loadConfig, PUBLIC_HTTP_POLICY, type AppConfig } from "../config.js";
import { assertConfigLimits } from "../utils/validation.js";
import { createAnnecySigMcpServer } from "../server.js";
import { checkBearer } from "./httpAuth.js";
import {
  buildRateLimitedResponse,
  evaluateHeavyToolRateLimit,
  evaluateRateLimit,
  getClientIp,
  getRateLimitStore,
  HEAVY_TOOL_NAMES,
  RateLimitUnavailableError,
} from "./rateLimit.js";
import { handleInternalHealth, handlePublicHealth } from "./httpHealth.js";
import { logger, warnIfPublicTokenMissing } from "./logger.js";

export interface HttpHandlerOptions {
  /** Config explicite (utile pour tests). Sinon `loadConfig()` à chaque appel. */
  config?: AppConfig;
}

export { REMOTE_PUBLIC_TOOLS, REMOTE_INTERNAL_TOOLS_EXCLUDED } from "../tools/catalog.js";

function getCfg(options?: HttpHandlerOptions): AppConfig {
  if (options?.config) return options.config;
  const cfg = loadConfig();
  assertConfigLimits(cfg);
  return cfg;
}

/**
 * En-têtes CORS du transport HTTP MCP.
 *
 * - Si `MCP_CORS_ALLOWED_ORIGINS=*` (défaut) : `Access-Control-Allow-Origin: *`
 *   (comportement historique, sans cookies).
 * - Sinon, l'origine est echo-back si elle figure dans la liste, et un
 *   `Vary: Origin` est ajouté pour ne pas casser les caches CDN.
 *
 * Headers acceptés : `Authorization, Content-Type, MCP-Protocol-Version`.
 * Méthodes : `GET, POST, OPTIONS` (pas de DELETE — stateless).
 * Pas de `Access-Control-Allow-Credentials` (auth Bearer uniquement).
 */
function corsHeaders(cfg: AppConfig, requestOrigin: string | null): Record<string, string> {
  const allowed = cfg.remote.corsAllowedOrigins;
  const base: Record<string, string> = {
    "access-control-allow-headers": "Authorization, Content-Type, MCP-Protocol-Version",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-max-age": "86400",
  };
  if (allowed.length === 1 && allowed[0] === "*") {
    base["access-control-allow-origin"] = "*";
    return base;
  }
  if (requestOrigin && allowed.includes(requestOrigin)) {
    base["access-control-allow-origin"] = requestOrigin;
    base["vary"] = "Origin";
    return base;
  }
  // Origine non autorisée : on n'émet pas `Access-Control-Allow-Origin`. Le
  // navigateur bloquera la requête côté client. C'est la stratégie la plus
  // simple et la plus prudente (cf. Tâche 7).
  base["vary"] = "Origin";
  return base;
}

function withCorsHeaders(response: Response, cfg: AppConfig, requestOrigin: string | null): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(cfg, requestOrigin))) headers.set(k, v);
  if (headers.has("retry-after") && headers.has("access-control-allow-origin")) {
    headers.append("access-control-expose-headers", "Retry-After");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const MAX_REQUEST_KIB = 256;
const MAX_REQUEST_BYTES = MAX_REQUEST_KIB * 1024;
const MAX_BATCH_MESSAGES = 100;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// Réserve pour les identifiants issus du corps borné, les erreurs et la syntaxe du lot.
const RESPONSE_ERROR_RESERVE = MAX_REQUEST_BYTES + MAX_BATCH_MESSAGES * 256 + 2;
const invalidJsonMessage = "Le corps de la requête contient du JSON invalide. Vérifiez sa syntaxe.";

function rpcError(status: number, code: number, message: string, headers?: Record<string, string>): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers });
}

const rpcMessages: Partial<Record<number, string>> = {
  [-32700]: invalidJsonMessage,
  [-32600]: "La requête MCP est invalide. Vérifiez le format JSON-RPC de votre client.",
  [-32601]: "Méthode MCP inconnue. Vérifiez le nom de la méthode.",
  [-32602]: "Paramètres invalides. Vérifiez les champs requis et leurs types.",
  [-32603]: "Erreur interne du serveur MCP. Réessayez dans quelques instants.",
};

function publicRpcMessage(message: JSONRPCMessage): JSONRPCMessage {
  if ("error" in message) {
    const { code } = message.error;
    return { ...message, error: { code, message: rpcMessages[code] ?? "Requête MCP refusée." } };
  }
  if ("result" in message && message.result.isError === true) {
    const code = toolErrorCode(message.result);
    const text = JSON.stringify({ error: { code, message: errorMessages[code] } });
    return { ...message, result: { isError: true, content: [{ type: "text", text }] } };
  }
  return message;
}

function hasJsonRpcHeaders(req: Request): boolean {
  const mediaType = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const accept = req.headers.get("accept");
  return req.method === "POST" && mediaType === "application/json" &&
    !!accept?.includes("application/json") && accept.includes("text/event-stream");
}

async function readJsonBody(req: Request, signal: AbortSignal): Promise<{ body: unknown } | { error: Response }> {
  try {
    const { text } = await readBoundedText(req, MAX_REQUEST_BYTES, signal);
    return { body: JSON.parse(text) as unknown };
  } catch (error) {
    signal.throwIfAborted();
    return { error: error instanceof BodyTooLargeError
      ? rpcError(413, -32000, `La requête dépasse ${MAX_REQUEST_KIB} Kio. Réduisez sa taille ou envoyez plusieurs requêtes.`)
      : rpcError(400, -32700, invalidJsonMessage) };
  }
}

function toolCalls(body: unknown): string[] {
  const messages = (Array.isArray(body) ? body : [body]) as
    Array<{ method?: string; params?: { name?: unknown } } | null>;
  return messages.flatMap(message => {
    const name = message?.params?.name;
    return message?.method === "tools/call" && typeof name === "string" ? [name] : [];
  });
}

async function withRequestBudget(
  req: Request,
  initialMs: number,
  run: (signal: AbortSignal, setBudget: (ms: number) => void) => Promise<Response>,
): Promise<Response> {
  const controller = new AbortController();
  const signal = AbortSignal.any([req.signal, controller.signal]);
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const setBudget = (ms: number) => {
    clearTimeout(timer);
    const remaining = ms - (performance.now() - start);
    if (remaining <= 0) controller.abort();
    else timer = setTimeout(() => controller.abort(), remaining);
  };
  const error = () => req.signal.aborted
    ? rpcError(408, -32030, "La requête a été annulée.")
    : rpcError(504, -32030, "Le serveur n’a pas répondu à temps. Réduisez le volume de la requête si possible, puis réessayez.");
  if (signal.aborted) return error();
  let onAbort!: () => void;
  const aborted = new Promise<Response>(resolve => {
    onAbort = () => resolve(error());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  setBudget(initialMs);
  try {
    return await Promise.race([aborted, run(signal, setBudget)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

let bootWarningEmitted = false;

/**
 * Handler MCP principal. Web standard `Request` → `Response` :
 * compatible Vercel Node functions (Fetch handler), Cloudflare Workers,
 * Deno, Bun, etc.
 */
export async function handleHttpMcpRequest(
  req: Request,
  options?: HttpHandlerOptions,
): Promise<Response> {
  const cfg = getCfg(options);
  const requestOrigin = req.headers.get("origin");

  // 1. Preflight CORS — jamais rate-limité, jamais authentifié.
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(cfg, requestOrigin) });
  }

  if (!bootWarningEmitted) {
    bootWarningEmitted = true;
    warnIfPublicTokenMissing({
      bearerRequired: cfg.remote.publicReadToken !== undefined,
      publicOnly: PUBLIC_HTTP_POLICY.publicOnly,
    });
  }

  const response = await withRequestBudget(req, cfg.remote.requestTimeoutMs, async (signal, setBudget) => {
    try {
      signal.throwIfAborted();
      const ip = getClientIp(req);
      const store = cfg.remote.rateLimitEnabled
        ? getRateLimitStore({ requireShared: cfg.remote.rateLimitRequireShared }).store
        : undefined;
      // Les quotas IP et global protègent aussi les requêtes sans authentification.
      if (store) {
        const decision = await evaluateRateLimit(store, {
          enabled: true,
          ipPerMinute: cfg.remote.rateLimitIpPerMinute,
          globalPerMinute: cfg.remote.rateLimitGlobalPerMinute,
          heavyToolPerHour: cfg.remote.rateLimitHeavyToolPerHour,
        }, { ip, signal });
        if (!decision.ok && decision.retryAfterSeconds !== undefined) {
          logger.warn("rate_limit.blocked", { reason: decision.reason });
          return buildRateLimitedResponse(decision.retryAfterSeconds);
        }
      }
      signal.throwIfAborted();

      const auth = checkBearer(req, { expectedToken: cfg.remote.publicReadToken });
      if (!auth.ok && auth.response) {
        logger.info("auth.rejected", { reason: auth.reason });
        return auth.response;
      }

      let parsedBody: unknown;
      if (hasJsonRpcHeaders(req)) {
        const parsed = await readJsonBody(req, signal);
        if ("error" in parsed) return parsed.error;
        parsedBody = parsed.body;
      }
      if (Array.isArray(parsedBody) && parsedBody.length > MAX_BATCH_MESSAGES) {
        return rpcError(400, -32600, "Un lot MCP ne peut pas dépasser 100 messages.");
      }
      const calls = toolCalls(parsedBody);
      const heavyCalls = calls.filter(name => HEAVY_TOOL_NAMES.has(name));
      if (heavyCalls.length) setBudget(Math.min(cfg.remote.heavyToolTimeoutMs, cfg.remote.requestTimeoutMs));
      if (store) {
        // La première unité est déjà facturée avant l'authentification. Réserver
        // les suivantes avant tout outil évite une exécution partielle du lot.
        for (let i = 1; i < calls.length; i++) {
          const decision = await evaluateRateLimit(store, {
            enabled: true,
            ipPerMinute: cfg.remote.rateLimitIpPerMinute,
            globalPerMinute: cfg.remote.rateLimitGlobalPerMinute,
            heavyToolPerHour: cfg.remote.rateLimitHeavyToolPerHour,
          }, { ip, signal });
          if (!decision.ok && decision.retryAfterSeconds !== undefined) {
            logger.warn("rate_limit.blocked", { reason: decision.reason });
            return buildRateLimitedResponse(decision.retryAfterSeconds);
          }
        }
        for (const name of heavyCalls) {
          const decision = await evaluateHeavyToolRateLimit(store, cfg.remote.rateLimitHeavyToolPerHour, { ip, toolName: name, signal });
          if (!decision.ok && decision.retryAfterSeconds !== undefined) {
            logger.warn("rate_limit.blocked", { reason: decision.reason, tool: name });
            return buildRateLimitedResponse(decision.retryAfterSeconds);
          }
        }
      }
      signal.throwIfAborted();

      const outputBudget = new AbortController();
      const toolSignal = AbortSignal.any([signal, outputBudget.signal]);
      const server = createAnnecySigMcpServer({ ...cfg, requestSignal: toolSignal }, { transport: "http" });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MAX_REQUEST_BYTES,
      });
      transport.onerror = () => logger.error("transport.error");
      const send = transport.send.bind(transport);
      let responseBytes = 0;
      transport.send = (message, options) => {
        let safe = publicRpcMessage(message);
        const bytes = Buffer.byteLength(JSON.stringify(safe));
        if (outputBudget.signal.aborted || responseBytes + bytes > MAX_RESPONSE_BYTES - RESPONSE_ERROR_RESERVE) {
          outputBudget.abort();
          if (!("id" in safe)) return Promise.resolve();
          safe = {
            jsonrpc: "2.0", id: safe.id,
            error: { code: -32000, message: "La réponse cumulée dépasse 8 Mio. Réduisez le volume de la requête." },
          };
        } else {
          responseBytes += bytes;
        }
        return send(safe, options);
      };
      try {
        await server.connect(transport);
        signal.throwIfAborted();
        const response = await transport.handleRequest(req, { parsedBody });
        if (!response.ok && response.headers.get("content-type")?.includes("application/json")) {
          return Response.json(publicRpcMessage(await response.json() as JSONRPCMessage), response);
        }
        return response;
      } finally {
        await server.close().catch(() => {});
      }
    } catch (error) {
      if (error instanceof RateLimitUnavailableError) {
        const headers = error.retryAfterSeconds === undefined ? undefined : { "retry-after": String(error.retryAfterSeconds) };
        const message = headers
          ? "Le service de quota est temporairement indisponible. Réessayez dans quelques instants."
          : "Le service de quota est indisponible. Contactez l’assistance si le problème persiste.";
        return rpcError(503, -32031, message, headers);
      }
      if (!signal.aborted) logger.error("mcp.handler_error");
      return rpcError(500, -32603, "Erreur interne du serveur MCP HTTP.");
    }
  });
  return withCorsHeaders(response, cfg, requestOrigin);
}

/**
 * Handler `/api/health` — diagnostic léger, payload minimal public.
 *
 * Retourne uniquement `status`, `server`, `transport`, `serverVersion`,
 * `mode`, `publicOnly`, `bearerRequired`. Pas d'uptime, pas de stats — voir
 * `handleInternalHealthRequest` pour le diagnostic complet.
 */
export function handleHttpHealthRequest(
  req: Request,
  options?: HttpHandlerOptions,
): Response {
  const requestOrigin = req.headers.get("origin");
  let cfg: AppConfig | undefined;
  try {
    cfg = getCfg(options);
  } catch {
    // On reste minimal même si la config échoue — pas de message exploitable.
    return new Response(
      JSON.stringify({
        status: "error",
        server: "annecy-sig-mcp",
        transport: "http",
      }),
      {
        status: 500,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      },
    );
  }
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(cfg, requestOrigin) });
  }
  const response = handlePublicHealth(cfg);
  return withCorsHeaders(response, cfg, requestOrigin);
}

/**
 * Handler `/api/health/internal` — diagnostic détaillé, **protégé par Bearer**
 * (`MCP_ADMIN_TOKEN` dédié).
 */
export async function handleHttpInternalHealthRequest(
  req: Request,
  options?: HttpHandlerOptions,
): Promise<Response> {
  const requestOrigin = req.headers.get("origin");
  const cfg = getCfg(options);
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(cfg, requestOrigin) });
  }
  const response = await handleInternalHealth(req, { cfg });
  return withCorsHeaders(response, cfg, requestOrigin);
}
