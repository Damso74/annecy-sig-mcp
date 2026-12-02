/**
 * Logger JSON ligne-par-ligne (NDJSON) sur **stderr** uniquement.
 *
 * Contrainte forte : ne **jamais** écrire sur stdout — le transport stdio MCP
 * y est sensible (un caractère hors trame casse le client). Tous les logs
 * passent par `console.error` (stderr), conformément au contrat existant.
 *
 * Usage :
 *
 *   logger.info("tool.exec", { tool: "query_layer", layerId: 9, latencyMs: 124 });
 *   logger.error("arcgis.error", { tool: "query_layer", code: "ARCGIS_ERROR" });
 *
 * Format de ligne :
 *
 *   {"ts":"2026-05-02T15:50:01.123Z","level":"info","event":"tool.exec",
 *    "tool":"query_layer","layerId":9,"latencyMs":124}
 *
 * Compteurs runtime (`getLoggerStats`) exposés via `/api/health/internal`.
 *
 * Les événements n'acceptent que des champs de diagnostic structurés.
 */

import { isServiceKeyAllowed } from "../registry.js";
import { TOOL_NAMES } from "../tools/catalog.js";
import { errorCode, errorMessages, toolErrorCode, type ErrorCode } from "../utils/errors.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

let toolCallsTotal = 0;
let toolErrorsTotal = 0;
let lastToolErrorAt: number | null = null;
let lastToolErrorMessage: string | null = null;

/** Réinitialise les compteurs (test). */
export function resetLoggerStats(): void {
  toolCallsTotal = 0;
  toolErrorsTotal = 0;
  lastToolErrorAt = null;
  lastToolErrorMessage = null;
}

/** Statistiques agrégées exposées via `/api/health/internal`. */
export function getLoggerStats(): {
  toolCallsTotal: number;
  toolErrorsTotal: number;
  lastToolErrorAt: string | null;
  lastToolErrorMessage: string | null;
} {
  return {
    toolCallsTotal,
    toolErrorsTotal,
    lastToolErrorAt: lastToolErrorAt ? new Date(lastToolErrorAt).toISOString() : null,
    lastToolErrorMessage,
  };
}

/**
 * Sanitisation conservatrice d'un message d'erreur avant log :
 * - retire toute occurrence d'« authorization: bearer ... » ;
 * - retire les tokens potentiels (séquences alpha-num ≥ 24).
 *
 * Cette fonction n'a pas vocation à remplacer les bonnes pratiques côté
 * appelant (ne pas inclure de secret dans un message d'exception) ; c'est
 * un filet de sécurité.
 */
export function sanitizeMessage(message: string): string {
  return message
    .replace(/authorization\s*:\s*bearer\s+[^\s,]+/gi, "authorization: <redacted>")
    .replace(/\bbearer\s+[A-Za-z0-9._\-=]{4,}/gi, "bearer <redacted>")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "<redacted-token>");
}

/** Arrondit une coordonnée pour log (3 décimales ≈ 110 m de résolution). */
export function roundCoord(n: number | undefined): number | undefined {
  if (n === undefined || !Number.isFinite(n)) return undefined;
  return Math.round(n * 1000) / 1000;
}

type LogFields = {
  tool?: string;
  serviceKey?: string;
  layerId?: number;
  mode?: "public" | "internal";
  latencyMs?: number;
  code?: ErrorCode;
  status?: "ok" | "tool-error";
  reason?: string;
  publicOnly?: boolean;
  issueCount?: number;
};

const logReasons = new Set([
  "missing", "invalid", "empty", "wrong-scheme", "ip-per-minute", "global-per-minute", "heavy-tool-per-hour",
]);

function emit(level: LogLevel, event: string, fields: LogFields): void {
  const { tool, serviceKey, layerId, mode, latencyMs, code, status, reason, publicOnly, issueCount } = fields;
  console.error(JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    tool: tool && TOOL_NAMES.has(tool) ? tool : undefined,
    serviceKey: serviceKey && isServiceKeyAllowed(serviceKey) ? serviceKey : undefined,
    layerId: Number.isSafeInteger(layerId) ? layerId : undefined,
    mode: mode === "public" || mode === "internal" ? mode : undefined,
    latencyMs: Number.isFinite(latencyMs) ? latencyMs : undefined,
    code: code && Object.hasOwn(errorMessages, code) ? code : undefined,
    status: status === "ok" || status === "tool-error" ? status : undefined,
    reason: reason && logReasons.has(reason) ? reason : undefined,
    publicOnly: typeof publicOnly === "boolean" ? publicOnly : undefined,
    issueCount: Number.isSafeInteger(issueCount) ? issueCount : undefined,
  }));
}

export const logger = {
  debug(event: string, payload: LogFields = {}): void {
    if (process.env.LOG_LEVEL === "debug") emit("debug", event, payload);
  },
  info(event: string, payload: LogFields = {}): void {
    emit("info", event, payload);
  },
  warn(event: string, payload: LogFields = {}): void {
    emit("warn", event, payload);
  },
  error(event: string, payload: LogFields = {}): void {
    if (event === "tool.error") {
      toolErrorsTotal++;
      lastToolErrorAt = Date.now();
      lastToolErrorMessage = errorMessages[payload.code ?? "INTERNAL_ERROR"];
    }
    emit("error", event, payload);
  },
};

/**
 * Wrappe l'exécution d'un outil MCP : log JSON `tool.exec` (succès) ou
 * `tool.error` (échec) avec latence, code d'erreur, et contexte couche.
 *
 * Le wrapper **ne mute pas** la valeur de retour ni les erreurs (rethrow tel quel).
 *
 * Cas particulier : si la callback retourne `{ isError: true, ... }` (cas du
 * SDK MCP qui sérialise l'erreur dans la réponse au lieu de throw), on
 * considère l'appel comme un échec et on incrémente `toolErrorsTotal`.
 */
export async function withToolTracing<T>(
  toolName: string,
  ctx: { serviceKey?: string; layerId?: number; mode?: string; lat?: number; lon?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  toolCallsTotal++;
  const trace: LogFields = { tool: toolName, serviceKey: ctx.serviceKey, layerId: ctx.layerId };
  if (ctx.mode === "public" || ctx.mode === "internal") trace.mode = ctx.mode;
  try {
    const result = await fn();
    const latencyMs = Date.now() - startedAt;
    if (typeof result === "object" && result !== null && (result as { isError?: boolean }).isError === true) {
      logger.error("tool.error", { ...trace, latencyMs, status: "tool-error", code: toolErrorCode(result) });
      return result;
    }
    logger.info("tool.exec", { ...trace, latencyMs, status: "ok" });
    return result;
  } catch (e) {
    logger.error("tool.error", { ...trace, latencyMs: Date.now() - startedAt, code: errorCode(e) });
    throw e;
  }
}

/**
 * À appeler une fois au boot du transport HTTP : émet un warning explicite si
 * la config remote n'a pas de Bearer activé alors qu'on est probablement en
 * environnement déployé (heuristique `VERCEL_ENV` / `NODE_ENV`).
 */
export function warnIfPublicTokenMissing(opts: {
  bearerRequired: boolean;
  publicOnly: boolean;
}): void {
  if (opts.bearerRequired) return;
  const isRemote =
    process.env.VERCEL === "1" ||
    process.env.VERCEL_ENV !== undefined ||
    process.env.NODE_ENV === "production";
  if (!isRemote) return;
  logger.warn("auth.bearer_disabled", { publicOnly: opts.publicOnly });
}
