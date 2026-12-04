const DEFAULT_BASE = "https://portailsig.annecy.fr/server/rest/services";

export function isHostedRuntime(): boolean {
  return process.env.VERCEL === "1" || process.env.VERCEL_ENV !== undefined || process.env.NODE_ENV === "production";
}

function readEnvInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function readEnvMode(key: string, fallback: "public" | "internal"): "public" | "internal" {
  const v = (process.env[key] ?? "").toLowerCase();
  if (v === "internal") return "internal";
  if (v === "public") return "public";
  return fallback;
}

function readEnvBool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

function readEnvOptionalString(key: string): string | undefined {
  const v = process.env[key];
  if (v === undefined) return undefined;
  const trimmed = v.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readEnvCsv(key: string): string[] | undefined {
  const raw = readEnvOptionalString(key);
  if (raw === undefined) return undefined;
  if (raw === "*") return ["*"];
  return raw
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

export const PUBLIC_HTTP_POLICY = {
  publicOnly: true,
  allowInternalTools: false,
  defaultMode: "public",
} as const;

export interface AppConfig {
  requestSignal?: AbortSignal;
  annecySigBaseUrl: string;
  defaultResultLimit: number;
  maxResultLimit: number;
  defaultMode: "public" | "internal";
  arcgisTimeoutMs: number;
  arcgisMaxResponseBytes: number;
  arcgisCacheTtlMs: number;
  /** TTL spécifique pour les schémas de couches (`?f=pjson`) — change rarement. */
  arcgisMetadataCacheTtlMs: number;
  reportOutputDir: string;
  /** Hostname autorisée pour les requêtes ArcGIS (sans schéma). */
  allowedHost: string;
  /** Plafond rayon `search_nearby` (mètres), configurable via MAX_SEARCH_RADIUS_METERS. */
  maxSearchRadiusMeters: number;
  /** Paramètres du transport HTTP public. */
  remote: {
    publicOnly: boolean;
    allowInternalTools: boolean;
    /**
     * Token Bearer optionnel exigé sur `/api/mcp`.
     * - Indéfini (`MCP_PUBLIC_READ_TOKEN` non défini) : auth désactivée
     *   (utile en local/test, à éviter en prod Vercel).
     * - Défini : `Authorization: Bearer <token>` requis (sinon `401`).
     *
     * Source unique de vérité côté serveur — jamais journalisé.
     */
    publicReadToken?: string;
    /** Identifiant dédié au diagnostic HTTP interne. */
    adminToken?: string;
    /** Origines CORS autorisées. `["*"]` (défaut) → comportement historique. */
    corsAllowedOrigins: string[];
    /** Timeout global d'une requête `/api/mcp` (ms). */
    requestTimeoutMs: number;
    /** Timeout dédié aux outils lourds (ms). */
    heavyToolTimeoutMs: number;
    /** Active le rate limiting (défaut `true`). */
    rateLimitEnabled: boolean;
    /**
     * Exige le backend Redis partagé (défaut `false`). Sans lui, `/api/mcp`
     * répond `503` au lieu de se replier sur le quota mémoire par instance.
     */
    rateLimitRequireShared: boolean;
    /** Limite IP/minute (défaut 60). */
    rateLimitIpPerMinute: number;
    /** Limite globale /api/mcp/minute (défaut 300). */
    rateLimitGlobalPerMinute: number;
    /** Limite outils lourds par IP/heure (défaut 30). */
    rateLimitHeavyToolPerHour: number;
  };
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function loadConfig(): AppConfig {
  const annecySigBaseUrl = normalizeBaseUrl(process.env.ANNECY_SIG_BASE_URL ?? DEFAULT_BASE);
  let allowedHost: string;
  try {
    allowedHost = new URL(annecySigBaseUrl).hostname;
  } catch {
    allowedHost = "portailsig.annecy.fr";
  }
  if (allowedHost !== "portailsig.annecy.fr") {
    throw new Error(
      `ANNECY_SIG_BASE_URL doit pointer vers portailsig.annecy.fr (hostname reçu: ${allowedHost}).`,
    );
  }
  const defaultResultLimit = readEnvInt("DEFAULT_RESULT_LIMIT", 100);
  const maxResultLimit = readEnvInt("MAX_RESULT_LIMIT", 1000);
  const arcgisTimeoutMs = readEnvInt("ARCGIS_TIMEOUT_MS", 10_000);
  const arcgisCacheTtlMs = readEnvInt("ARCGIS_CACHE_TTL_MS", 5 * 60_000);
  const arcgisMetadataCacheTtlMs = readEnvInt("ARCGIS_METADATA_CACHE_TTL_MS", 30 * 60_000);
  const maxSearchRadiusMeters = readEnvInt("MAX_SEARCH_RADIUS_METERS", 5000);

  const corsAllowedOrigins = readEnvCsv("MCP_CORS_ALLOWED_ORIGINS") ?? ["*"];

  return {
    annecySigBaseUrl,
    defaultResultLimit: Math.min(Math.max(defaultResultLimit, 1), maxResultLimit),
    maxResultLimit: Math.max(maxResultLimit, 1),
    defaultMode: readEnvMode("DEFAULT_MODE", "public"),
    arcgisTimeoutMs: Math.max(arcgisTimeoutMs, 500),
    arcgisMaxResponseBytes: Math.min(32 * 1024 * 1024, Math.max(1, readEnvInt("ARCGIS_MAX_RESPONSE_BYTES", 8 * 1024 * 1024))),
    arcgisCacheTtlMs: Math.max(arcgisCacheTtlMs, 0),
    arcgisMetadataCacheTtlMs: Math.max(arcgisMetadataCacheTtlMs, 0),
    reportOutputDir: process.env.REPORT_OUTPUT_DIR ?? "outputs",
    allowedHost,
    maxSearchRadiusMeters: Math.max(100, maxSearchRadiusMeters),
    remote: {
      publicOnly: PUBLIC_HTTP_POLICY.publicOnly,
      allowInternalTools: PUBLIC_HTTP_POLICY.allowInternalTools,
      publicReadToken: readEnvOptionalString("MCP_PUBLIC_READ_TOKEN"),
      adminToken: readEnvOptionalString("MCP_ADMIN_TOKEN"),
      corsAllowedOrigins,
      requestTimeoutMs: Math.max(1_000, readEnvInt("MCP_REQUEST_TIMEOUT_MS", 25_000)),
      heavyToolTimeoutMs: Math.max(1_000, readEnvInt("MCP_HEAVY_TOOL_TIMEOUT_MS", 20_000)),
      rateLimitEnabled: readEnvBool("MCP_RATE_LIMIT_ENABLED", true),
      rateLimitRequireShared: readEnvBool("MCP_RATE_LIMIT_REQUIRE_SHARED", false),
      rateLimitIpPerMinute: Math.max(1, readEnvInt("MCP_RATE_LIMIT_IP_PER_MINUTE", 60)),
      rateLimitGlobalPerMinute: Math.max(1, readEnvInt("MCP_RATE_LIMIT_GLOBAL_PER_MINUTE", 300)),
      rateLimitHeavyToolPerHour: Math.max(1, readEnvInt("MCP_RATE_LIMIT_HEAVY_TOOL_PER_HOUR", 30)),
    },
  };
}
