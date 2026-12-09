/**
 * Rate limiting léger pour `/api/mcp`.
 *
 * Objectifs :
 * - Protéger l'endpoint contre les abus (brute-force Bearer, DDoS sur outils
 *   lourds) sans rendre Redis obligatoire.
 * - Rester simple et auditables en code (aucune dépendance lourde).
 *
 * Architecture :
 * - `RateLimitStore` est une interface minimale `increment(key, windowMs)`.
 * - Deux implémentations :
 *   1. `InMemoryRateLimitStore` — Map en mémoire de l'instance Vercel. Suffit
 *      en local et en test ; en prod Vercel multi-instance, c'est une
 *      protection partielle (chaque instance compte indépendamment).
 *   2. `UpstashRedisRateLimitStore` — backend Redis Upstash via REST (pas de
 *      driver natif), activé seulement si `UPSTASH_REDIS_REST_URL` *et*
 *      `UPSTASH_REDIS_REST_TOKEN` sont définis. Pas de fallback silencieux :
 *      le store choisi est tracé via `getRateLimitStoreType()`, et le repli
 *      mémoire en hébergé émet `rate_limit.memory_fallback` à l'initialisation.
 *
 * Les compteurs identifient l'IP par `x-forwarded-for` (premier saut) puis
 * `x-real-ip`, fallback `unknown`. L'IP n'est **jamais** renvoyée au client
 * et apparaît tronquée/hashée dans les logs (cf. `redactIp`).
 */

import { createHash } from "node:crypto";
import { isHostedRuntime } from "../config.js";
import { readBoundedText } from "../utils/readBoundedText.js";
import { logger } from "./logger.js";
import { HEAVY_TOOL_NAMES } from "../tools/catalog.js";

export interface RateLimitState {
  count: number;
  /** Timestamp absolu (ms) de remise à zéro de la fenêtre. */
  resetAt: number;
}

export interface RateLimitStore {
  increment(key: string, windowMs: number, signal?: AbortSignal): Promise<RateLimitState>;
  reset?(key?: string): Promise<void>;
}

export type RateLimitStoreType = "memory" | "upstash" | "disabled" | "unavailable";

export class RateLimitUnavailableError extends Error {
  constructor(readonly retryAfterSeconds?: number) {
    super("Service de quota indisponible.");
  }
}

/** Store local borné ; les buckets expirent aussi en l'absence de trafic. */
export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, RateLimitState>();
  private nextExpiration = Infinity;
  private expirationTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly maxBuckets = 10_000) {
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) {
      throw new RangeError("Le nombre maximal de compteurs doit être un entier positif.");
    }
  }

  private scheduleExpiration(now: number): void {
    clearTimeout(this.expirationTimer);
    this.expirationTimer = undefined;
    if (!Number.isFinite(this.nextExpiration)) return;
    this.expirationTimer = setTimeout(() => {
      this.expirationTimer = undefined;
      const currentTime = Date.now();
      if (currentTime < this.nextExpiration) this.scheduleExpiration(currentTime);
      else this.purgeExpired(currentTime);
    }, Math.max(1, this.nextExpiration - now));
    // La rétention des quotas ne doit pas maintenir le processus local ouvert.
    this.expirationTimer.unref();
  }

  private purgeExpired(now: number): void {
    if (now < this.nextExpiration) return;
    this.nextExpiration = Infinity;
    for (const [key, state] of this.buckets) {
      if (state.resetAt <= now) this.buckets.delete(key);
      else this.nextExpiration = Math.min(this.nextExpiration, state.resetAt);
    }
    this.scheduleExpiration(now);
  }

  async increment(key: string, windowMs: number): Promise<RateLimitState> {
    const now = Date.now();
    this.purgeExpired(now);
    const existing = this.buckets.get(key);
    if (!existing) {
      if (this.buckets.size >= this.maxBuckets) {
        // Ne pas évincer un quota actif : une nouvelle IP ne réinitialise rien.
        throw new RateLimitUnavailableError(Math.max(1, Math.ceil((this.nextExpiration - now) / 1_000)));
      }
      const state: RateLimitState = { count: 1, resetAt: now + windowMs };
      this.buckets.set(key, state);
      if (state.resetAt < this.nextExpiration) {
        this.nextExpiration = state.resetAt;
        this.scheduleExpiration(now);
      }
      // Snapshot pour éviter qu'un appelant tienne une référence mutable.
      return { count: state.count, resetAt: state.resetAt };
    }
    existing.count += 1;
    return { count: existing.count, resetAt: existing.resetAt };
  }

  async reset(key?: string): Promise<void> {
    if (key === undefined) {
      this.buckets.clear();
      this.nextExpiration = Infinity;
      clearTimeout(this.expirationTimer);
      this.expirationTimer = undefined;
      return;
    }
    if (this.buckets.delete(key)) {
      this.nextExpiration = 0;
      this.purgeExpired(Date.now());
    }
  }

  /** Test-only : taille du store. */
  size(): number {
    return this.buckets.size;
  }
}

const INCREMENT_WITH_EXPIRY = `
local count = redis.call("INCR", KEYS[1])
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

const MAX_REDIS_RESPONSE_BYTES = 4_096;
const REDIS_TIMEOUT_MS = 1_000;
const REDIS_COOLDOWN_MS = 2_000;

/** Backend Redis REST. Une panne empêche l’admission de la requête MCP. */
export class UpstashRedisRateLimitStore implements RateLimitStore {
  private blockedUntil = 0;
  private probing = false;

  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  async increment(key: string, windowMs: number, signal?: AbortSignal): Promise<RateLimitState> {
    signal?.throwIfAborted();
    const remaining = this.blockedUntil - performance.now();
    if (remaining > 0 || this.probing) {
      throw new RateLimitUnavailableError(Math.max(1, Math.ceil(remaining / 1_000)));
    }
    const isProbe = this.blockedUntil !== 0;
    if (isProbe) this.probing = true;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify(["EVAL", INCREMENT_WITH_EXPIRY, 1, key, windowMs]),
        redirect: "error",
        signal: requestSignal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error("Échec de la commande de quota Redis");
      }
      const { text } = await readBoundedText(response, MAX_REDIS_RESPONSE_BYTES, requestSignal);
      const payload = JSON.parse(text) as { result?: unknown; error?: unknown } | null;
      const result = payload?.result;
      if (payload?.error !== undefined || !Array.isArray(result) || result.length !== 2 ||
          !Number.isSafeInteger(result[0]) || result[0] < 1 ||
          !Number.isSafeInteger(result[1]) || result[1] < 0) {
        throw new Error("Réponse de quota Redis invalide");
      }
      requestSignal.throwIfAborted();
      if (isProbe) this.blockedUntil = 0;
      return { count: result[0], resetAt: Date.now() + result[1] };
    } catch {
      signal?.throwIfAborted();
      this.blockedUntil = performance.now() + REDIS_COOLDOWN_MS;
      logger.warn("rate_limit.store_error");
      throw new RateLimitUnavailableError(REDIS_COOLDOWN_MS / 1_000);
    } finally {
      clearTimeout(timer);
      if (isProbe) this.probing = false;
    }
  }
}

let activeStore: RateLimitStore | null = null;
let activeStoreType: RateLimitStoreType = "disabled";

/**
 * Détermine et mémoïse le store actif. Retourne aussi le type pour exposer le
 * mode effectif via `/api/health/internal`.
 *
 * Choix :
 * - Upstash si `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` définis.
 * - Indisponible (503) si une seule des deux variables est définie, ou si
 *   `requireShared` (`MCP_RATE_LIMIT_REQUIRE_SHARED=true`) est actif sans Redis.
 * - Mémoire sinon ; en environnement hébergé, le quota n'est alors appliqué
 *   que par instance et un avertissement est journalisé une fois.
 */
export function getRateLimitStore(
  { requireShared = false }: { requireShared?: boolean } = {},
): { store: RateLimitStore; type: RateLimitStoreType } {
  if (activeStore !== null && !(requireShared && activeStoreType === "memory")) {
    return { store: activeStore, type: activeStoreType };
  }
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (url && token) {
    activeStore = new UpstashRedisRateLimitStore(url, token);
    activeStoreType = "upstash";
  } else if (requireShared || url || token) {
    activeStore = null;
    activeStoreType = "unavailable";
    logger.warn("rate_limit.store_error", { reason: url || token ? "invalid" : "missing" });
    throw new RateLimitUnavailableError();
  } else {
    activeStore = new InMemoryRateLimitStore();
    activeStoreType = "memory";
    if (isHostedRuntime()) logger.warn("rate_limit.memory_fallback", { reason: "missing" });
  }
  return { store: activeStore, type: activeStoreType };
}

/** Test-only : permet d'injecter un store ou de le réinitialiser. */
export function setRateLimitStoreForTests(
  store: RateLimitStore | null,
  type: RateLimitStoreType = "memory",
): void {
  activeStore = store;
  activeStoreType = store === null ? "disabled" : type;
}

/** Type de store actif (exposé via `/api/health/internal`). */
export function getRateLimitStoreType(): RateLimitStoreType {
  return activeStoreType;
}

export { HEAVY_TOOL_NAMES } from "../tools/catalog.js";

export interface RateLimitDecision {
  ok: boolean;
  /** Si bloqué : durée à attendre côté client (s). */
  retryAfterSeconds?: number;
  /** Si bloqué : nom de la limite touchée (debug, jamais renvoyé brut). */
  reason?: "ip-per-minute" | "global-per-minute" | "heavy-tool-per-hour";
}

export interface RateLimitConfig {
  enabled: boolean;
  ipPerMinute: number;
  globalPerMinute: number;
  heavyToolPerHour: number;
}

export interface RateLimitInputs {
  ip: string;
  toolName?: string;
  signal?: AbortSignal;
}

/**
 * Applique les trois fenêtres de rate limit (IP/min, global/min, outil
 * lourd/h). On évalue dans un ordre stable pour produire un `retryAfter`
 * pertinent en première limite touchée.
 */
export async function evaluateRateLimit(
  store: RateLimitStore,
  cfg: RateLimitConfig,
  inputs: RateLimitInputs,
): Promise<RateLimitDecision> {
  if (!cfg.enabled) return { ok: true };

  const minuteMs = 60_000;
  const ipKey = `mcp:ip:${inputs.ip}`;
  const globalKey = "mcp:global";

  const ipState = await store.increment(ipKey, minuteMs, inputs.signal);
  if (ipState.count > cfg.ipPerMinute) {
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, Math.ceil((ipState.resetAt - Date.now()) / 1000)),
      reason: "ip-per-minute",
    };
  }

  const globalState = await store.increment(globalKey, minuteMs, inputs.signal);
  if (globalState.count > cfg.globalPerMinute) {
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, Math.ceil((globalState.resetAt - Date.now()) / 1000)),
      reason: "global-per-minute",
    };
  }

  return evaluateHeavyToolRateLimit(store, cfg.heavyToolPerHour, inputs);
}

export async function evaluateHeavyToolRateLimit(
  store: RateLimitStore, perHour: number, { ip, toolName, signal }: RateLimitInputs,
): Promise<RateLimitDecision> {
  if (!toolName || !HEAVY_TOOL_NAMES.has(toolName)) return { ok: true };
  signal?.throwIfAborted();
  const state = await store.increment(`mcp:heavy:${ip}:${toolName}`, 60 * 60_000, signal);
  if (state.count <= perHour) return { ok: true };
  return {
    ok: false,
    retryAfterSeconds: Math.max(1, Math.ceil((state.resetAt - Date.now()) / 1000)),
    reason: "heavy-tool-per-hour",
  };
}

/**
 * Extrait l'IP cliente de manière conservatrice : `x-forwarded-for` premier
 * saut (Vercel injecte cet en-tête en bordure), puis `x-real-ip`, sinon
 * `"unknown"`. On ne fait jamais confiance à un en-tête côté serveur de
 * l'usager.
 */
export function getClientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") ?? "";
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const real = req.headers.get("x-real-ip");
  if (real && real.trim().length > 0) return real.trim();
  return "unknown";
}

/**
 * Sortie 429 conforme JSON-RPC (code applicatif `-32029`). On omet
 * volontairement l'IP brute du payload.
 */
export function buildRateLimitedResponse(retryAfterSeconds: number): Response {
  const wait = `${retryAfterSeconds} seconde${retryAfterSeconds === 1 ? "" : "s"}`;
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32029,
        message: `Limite de requêtes atteinte. Réessayez dans ${wait}.`,
        data: { retryAfterSeconds },
      },
      id: null,
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(retryAfterSeconds),
      },
    },
  );
}

/** Hash court d'IP pour traçabilité minimale en logs (pas de PII brute). */
export function redactIp(ip: string): string {
  if (ip === "unknown") return "unknown";
  return `ip:${createHash("sha256").update(ip).digest("hex").slice(0, 8)}`;
}
