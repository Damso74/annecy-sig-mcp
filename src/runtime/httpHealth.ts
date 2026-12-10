/**
 * Healthchecks HTTP — séparation public minimal / internal détaillé.
 *
 * - `handlePublicHealth` : payload réduit, renvoyé sans authentification, sans
 *   informations exploitables pour la reconnaissance (uptime, stats cache,
 *   compteurs d'erreurs, etc.). Convient pour Better Stack / UptimeRobot.
 *
 * - `handleInternalHealth` : diagnostic détaillé, réservé au Bearer admin dédié.
 *
 * Ne jamais inclure dans une réponse de health :
 * - la valeur d'un token, même tronqué ;
 * - l'IP cliente brute ;
 * - un Authorization header ;
 * - une variable d'env brute autre que les flags non sensibles listés.
 */

import { PUBLIC_HTTP_POLICY, type AppConfig } from "../config.js";
import { SERVER_VERSION } from "./version.js";
import { getArcgisHttpStats } from "../arcgis/httpClient.js";
import { getLoggerStats, logger } from "./logger.js";
import { getRateLimitStore, RateLimitUnavailableError, type RateLimitStoreType } from "./rateLimit.js";
import { checkBearer } from "./httpAuth.js";

const HEALTH_BOOTED_AT = Date.now();

function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

/**
 * Payload minimal public — pas d'uptime, pas de stats, pas de message
 * d'erreur. Si la config échoue, on signale un état dégradé sans rien
 * révéler.
 */
export function handlePublicHealth(_cfg?: AppConfig): Response {
  // `bearerRequired` n'est plus exposé ici : inutile aux sondes de
  // disponibilité, il renseignait un tiers sur l'activation de l'auth. Il
  // reste dans `/api/health/internal` (config.bearerRequired).
  return jsonResponse(200, {
    status: "ok",
    server: "annecy-sig-mcp",
    transport: "http" as const,
    serverVersion: SERVER_VERSION,
    mode: "public" as const,
    publicOnly: PUBLIC_HTTP_POLICY.publicOnly,
  });
}

export interface InternalHealthOptions {
  cfg: AppConfig;
}

function getHealthRateLimitStoreType(remote: AppConfig["remote"]): RateLimitStoreType {
  if (!remote.rateLimitEnabled) return "disabled";
  // La fonction Vercel de santé peut démarrer indépendamment de /api/mcp.
  try {
    return getRateLimitStore({ requireShared: remote.rateLimitRequireShared }).type;
  } catch (error) {
    if (error instanceof RateLimitUnavailableError) return "unavailable";
    throw error;
  }
}

function bearerDenialReason(req: Request, expected: string): string | undefined {
  const check = checkBearer(req, { expectedToken: expected });
  return check.ok ? undefined : (check.reason ?? "invalid");
}

/** Diagnostic détaillé avec authentification admin. */
export async function handleInternalHealth(
  req: Request,
  options: InternalHealthOptions,
): Promise<Response> {
  const cfg = options.cfg;
  const expected = cfg.remote.adminToken;
  // Réponse identique dans tous les cas de refus (aucune indication au client) ;
  // la cause exacte part uniquement dans les journaux serveur, pour distinguer
  // un jeton non configuré d'un appel sans jeton ou avec un mauvais jeton.
  const denialReason = !expected
    ? "admin-token-missing"
    : expected === cfg.remote.publicReadToken
      ? "admin-token-reuses-public"
      : bearerDenialReason(req, expected);
  if (denialReason !== undefined) {
    logger.warn("health.internal.denied", { reason: denialReason });
    return jsonResponse(
      401,
      { status: "error", error: "Authentification requise pour /api/health/internal." },
      { "www-authenticate": 'Bearer realm="annecy-sig-mcp-admin"' },
    );
  }

  const arcgis = getArcgisHttpStats();
  const tools = getLoggerStats();
  return jsonResponse(200, {
    status: "ok",
    server: "annecy-sig-mcp",
    transport: "http" as const,
    serverVersion: SERVER_VERSION,
    uptimeMs: Date.now() - HEALTH_BOOTED_AT,
    config: {
      publicOnly: PUBLIC_HTTP_POLICY.publicOnly,
      internalToolsAllowed: PUBLIC_HTTP_POLICY.allowInternalTools,
      bearerRequired: cfg.remote.publicReadToken !== undefined,
      adminTokenConfigured: cfg.remote.adminToken !== undefined,
      maxResultLimit: cfg.maxResultLimit,
      maxSearchRadiusMeters: cfg.maxSearchRadiusMeters,
      arcgisTimeoutMs: cfg.arcgisTimeoutMs,
      requestTimeoutMs: cfg.remote.requestTimeoutMs,
      heavyToolTimeoutMs: cfg.remote.heavyToolTimeoutMs,
      corsAllowedOrigins: cfg.remote.corsAllowedOrigins,
    },
    rateLimit: {
      enabled: cfg.remote.rateLimitEnabled,
      storeType: getHealthRateLimitStoreType(cfg.remote),
      ipPerMinute: cfg.remote.rateLimitIpPerMinute,
      globalPerMinute: cfg.remote.rateLimitGlobalPerMinute,
      heavyToolPerHour: cfg.remote.rateLimitHeavyToolPerHour,
    },
    runtime: {
      arcgis,
      tools,
    },
  });
}
