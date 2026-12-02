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
} from "./rateLimit.js";
import { handleInternalHealth, handlePublicHealth } from "./httpHealth.js";
import { logger, warnIfPublicTokenMissing } from "./logger.js";

export interface HttpHandlerOptions {
  /** Config explicite (utile pour tests). Sinon `loadConfig()` à chaque appel. */
  config?: AppConfig;
}

/**
 * Liste des outils enregistrés en remote public par défaut — utilisée par le
 * smoke test pour vérifier la non-régression. Doit rester synchronisée avec
 * la logique de `registerAnnecySigTools` (filtrage `allowInternalTools`).
 */
export const REMOTE_PUBLIC_TOOLS = [
  "list_services",
  "list_layers",
  "describe_layer",
  "query_layer",
  "search_nearby",
  "count_layer",
  "detect_data_quality_issues",
  "inventory_all_layers",
  "recommend_open_data_candidates",
  // V1.1 — découverte par intention citoyenne (matching lexical déterministe).
  "recommend_layers_for_intent",
  "generate_inventory_report",
  "generate_open_data_brief",
  "generate_chatbot_readiness_report",
  "generate_layer_action_plan",
  // V1.0 — vue travaux **public-light** (filtrée, jamais brute).
  "list_public_works",
  "search_public_works_nearby",
  // V1.2 — outil haut-niveau citoyen (router vers les outils existants).
  "citizen_query",
] as const;

/** Outils explicitement exclus du périmètre public remote. */
export const REMOTE_INTERNAL_TOOLS_EXCLUDED = [
  "list_current_works",
  "list_late_works",
  "generate_internal_dashboard_brief",
] as const;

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
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const MAX_REQUEST_BYTES = 256 * 1024;

function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

function publicRpcMessage(message: JSONRPCMessage): JSONRPCMessage {
  if ("error" in message) {
    const { code } = message.error;
    return { ...message, error: { code, message: "Requête MCP refusée." } };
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
  const tooLarge = () => ({ error: rpcError(413, -32000, "Request body too large") });
  if (Number(req.headers.get("content-length")) > MAX_REQUEST_BYTES) {
    void req.body?.cancel().catch(() => {});
    return tooLarge();
  }
  const parseError = () => ({ error: rpcError(400, -32700, "Parse error: Invalid JSON") });
  if (!req.body) return parseError();
  const reader = req.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return { body: JSON.parse(text + decoder.decode()) as unknown };
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) {
        cancel();
        return tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    cancel();
    signal.throwIfAborted();
    return parseError();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function heavyToolCalls(body: unknown): string[] {
  const messages = (Array.isArray(body) ? body : [body]) as
    Array<{ method?: string; params?: { name?: unknown } } | null>;
  return messages.flatMap(message => {
    const name = message?.params?.name;
    return message?.method === "tools/call" && typeof name === "string" && HEAVY_TOOL_NAMES.has(name) ? [name] : [];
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
    ? rpcError(408, -32030, "Request cancelled")
    : rpcError(504, -32030, "Request timeout");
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
      const store = cfg.remote.rateLimitEnabled ? getRateLimitStore().store : undefined;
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
      const heavyCalls = heavyToolCalls(parsedBody);
      if (heavyCalls.length) setBudget(Math.min(cfg.remote.heavyToolTimeoutMs, cfg.remote.requestTimeoutMs));
      if (store) {
        for (const name of heavyCalls) {
          const decision = await evaluateHeavyToolRateLimit(store, cfg.remote.rateLimitHeavyToolPerHour, { ip, toolName: name, signal });
          if (!decision.ok && decision.retryAfterSeconds !== undefined) {
            logger.warn("rate_limit.blocked", { reason: decision.reason, tool: name });
            return buildRateLimitedResponse(decision.retryAfterSeconds);
          }
        }
      }
      signal.throwIfAborted();

      const server = createAnnecySigMcpServer({ ...cfg, requestSignal: signal }, { transport: "http" });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MAX_REQUEST_BYTES,
      });
      transport.onerror = () => logger.error("transport.error");
      const send = transport.send.bind(transport);
      transport.send = (message, options) => send(publicRpcMessage(message), options);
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
    } catch {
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
