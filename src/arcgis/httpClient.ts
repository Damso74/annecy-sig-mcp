import type { AppConfig } from "../config.js";
import { AppError, isAppError } from "../utils/errors.js";
import { BodyTooLargeError, readBoundedText } from "../utils/readBoundedText.js";
import { assertArcgisUrl } from "./urls.js";

/**
 * V0.8 — abstraction HTTP minimale pour le client ArcGIS.
 *
 * Objectif : permettre l’injection d’un client mock en test (fixtures offline) sans perdre
 * les garde-fous (allowlist d’hôte, HTTPS, préfixe `ANNECY_SIG_BASE_URL`, lecture seule).
 *
 * Le client doit :
 * - effectuer un GET (jamais un POST / autre verbe) ;
 * - appliquer les garde-fous d’URL (`assertArcgisUrl`) ;
 * - respecter `cfg.arcgisTimeoutMs` ;
 * - retourner le JSON parsé ou jeter `AppError("ARCGIS_ERROR", …)`.
 *
 * Le cache mémoire reste interne au client réseau pour ne pas leaker entre tests.
 */
export interface ArcgisHttpClient {
  getJson(url: string, cfg: AppConfig): Promise<unknown>;
}

type CacheEntry = {
  expiresAt: number;
  bytes: number;
  value: unknown;
};

const networkCache = new Map<string, CacheEntry>();
const MAX_CACHE_ENTRIES = 128;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
let cachedBytes = 0;
let cacheGeneration = 0;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let scheduledExpiry = Infinity;

function removeCacheEntry(url: string): void {
  const entry = networkCache.get(url);
  if (!entry) return;
  cachedBytes -= entry.bytes;
  networkCache.delete(url);
}

function scheduleCacheExpiry(expiresAt: number): void {
  if (expiresAt >= scheduledExpiry) return;
  clearTimeout(expiryTimer);
  scheduledExpiry = expiresAt;
  const delay = Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now()));
  expiryTimer = setTimeout(() => {
    scheduledExpiry = Infinity;
    expiryTimer = undefined;
    const now = Date.now();
    let nextExpiry = Infinity;
    for (const [url, entry] of networkCache) {
      if (entry.expiresAt <= now) removeCacheEntry(url);
      else nextExpiry = Math.min(nextExpiry, entry.expiresAt);
    }
    scheduleCacheExpiry(nextExpiry);
  }, delay);
  expiryTimer.unref();
}

function cacheResponse(url: string, entry: CacheEntry): void {
  removeCacheEntry(url);
  if (entry.bytes > MAX_CACHE_BYTES) return;
  for (const key of networkCache.keys()) {
    if (networkCache.size < MAX_CACHE_ENTRIES && cachedBytes + entry.bytes <= MAX_CACHE_BYTES) break;
    removeCacheEntry(key);
  }
  networkCache.set(url, entry);
  cachedBytes += entry.bytes;
  scheduleCacheExpiry(entry.expiresAt);
}

let cacheHits = 0;
let cacheMisses = 0;
let lastArcgisErrorAt: number | null = null;
let lastArcgisErrorMessage: string | null = null;

/** Vide le cache GET ArcGIS (utile en test ou en cas de rotation manuelle). */
export function clearArcgisHttpCache(): void {
  clearTimeout(expiryTimer);
  expiryTimer = undefined;
  scheduledExpiry = Infinity;
  cacheGeneration++;
  cachedBytes = 0;
  networkCache.clear();
}

/** Statistiques runtime du cache HTTP ArcGIS (exposées par `/api/health`). */
export function getArcgisHttpStats(): {
  cacheHits: number;
  cacheMisses: number;
  cacheSize: number;
  lastArcgisErrorAt: string | null;
  lastArcgisErrorMessage: string | null;
} {
  return {
    cacheHits,
    cacheMisses,
    cacheSize: networkCache.size,
    lastArcgisErrorAt: lastArcgisErrorAt ? new Date(lastArcgisErrorAt).toISOString() : null,
    lastArcgisErrorMessage,
  };
}

/** Réinitialise les compteurs (test). */
export function resetArcgisHttpStats(): void {
  cacheHits = 0;
  cacheMisses = 0;
  lastArcgisErrorAt = null;
  lastArcgisErrorMessage = null;
}

/**
 * Heuristique : une URL `?f=pjson` (sans `/query`) est une métadonnée de couche
 * → bénéficie d'un TTL long (`arcgisMetadataCacheTtlMs`). Sinon TTL standard.
 */
function ttlFor(url: string, cfg: AppConfig): number {
  const isMeta = !url.includes("/query") && url.includes("f=pjson");
  return isMeta ? cfg.arcgisMetadataCacheTtlMs : cfg.arcgisCacheTtlMs;
}

/** ArcGIS signale aussi ses pannes en HTTP 200 : `{ error }` ou `{ status: "error", messages }`. */
function isArcgisErrorBody(body: unknown): boolean {
  if (body === null || typeof body !== "object") return false;
  return "error" in body || ("status" in body && body.status === "error");
}

export const networkArcgisHttpClient: ArcgisHttpClient = {
  async getJson(url: string, cfg: AppConfig): Promise<unknown> {
    cfg.requestSignal?.throwIfAborted();
    assertArcgisUrl(cfg.annecySigBaseUrl, url, cfg.allowedHost);
    const now = Date.now();
    const ttl = ttlFor(url, cfg);
    const cached = networkCache.get(url);
    if (cached && cached.expiresAt <= now) removeCacheEntry(url);
    if (ttl > 0 && cached && cached.expiresAt > now && cached.bytes <= cfg.arcgisMaxResponseBytes) {
      // L'ordre de la Map représente l'utilisation, du plus ancien au plus récent.
      networkCache.delete(url);
      networkCache.set(url, cached);
      cacheHits++;
      return cached.value;
    }
    cacheMisses++;
    const generation = cacheGeneration;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), cfg.arcgisTimeoutMs);
    const signal = cfg.requestSignal ? AbortSignal.any([controller.signal, cfg.requestSignal]) : controller.signal;
    let text: string;
    let bytes: number;
    try {
      const res = await fetch(url, { method: "GET", redirect: "manual", signal });
      if (!res.ok) {
        lastArcgisErrorAt = Date.now();
        lastArcgisErrorMessage = `HTTP ${res.status}`;
        void res.body?.cancel().catch(() => {});
        throw new AppError("ARCGIS_ERROR", `ArcGIS HTTP ${res.status}`, {
          details: { status: res.status },
          hint: "Vérifier la disponibilité du portail SIG.",
        });
      }
      ({ text, bytes } = await readBoundedText(res, cfg.arcgisMaxResponseBytes, signal));
    } catch (error) {
      cfg.requestSignal?.throwIfAborted();
      if (controller.signal.aborted) {
        lastArcgisErrorAt = Date.now();
        lastArcgisErrorMessage = "timeout";
        throw new AppError("ARCGIS_ERROR", `Timeout ArcGIS après ${cfg.arcgisTimeoutMs} ms.`, {
          hint: "Réduire le volume demandé ou augmenter ARCGIS_TIMEOUT_MS.",
        });
      }
      if (isAppError(error)) throw error;
      lastArcgisErrorAt = Date.now();
      if (error instanceof BodyTooLargeError) {
        lastArcgisErrorMessage = "Réponse ArcGIS trop volumineuse.";
        throw new AppError("ARCGIS_ERROR", lastArcgisErrorMessage, {
          details: { maxBytes: cfg.arcgisMaxResponseBytes },
        });
      }
      lastArcgisErrorMessage = "Erreur de transport ArcGIS.";
      throw new AppError("ARCGIS_ERROR", lastArcgisErrorMessage, { cause: error });
    } finally {
      clearTimeout(timeout);
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      // Une erreur mise en cache prolongerait une panne passagère pendant tout le TTL.
      if (ttl > 0 && generation === cacheGeneration && !isArcgisErrorBody(parsed)) {
        cacheResponse(url, { expiresAt: Date.now() + ttl, bytes, value: parsed });
      }
      return parsed;
    } catch {
      lastArcgisErrorAt = Date.now();
      lastArcgisErrorMessage = "non-JSON response";
      throw new AppError("ARCGIS_ERROR", "Réponse ArcGIS non JSON.");
    }
  },
};

let activeClient: ArcgisHttpClient = networkArcgisHttpClient;

/**
 * Remplace (ou réinitialise) le client HTTP ArcGIS actif. Strictement réservé aux tests
 * et aux harness offline : le code de production ne doit jamais l’appeler.
 *
 * Passer `null` pour revenir au client réseau par défaut.
 */
export function setArcgisHttpClient(client: ArcgisHttpClient | null): void {
  activeClient = client ?? networkArcgisHttpClient;
}

/** Récupère le client actif. Utilisé en interne par `client.ts`. */
export function getArcgisHttpClient(): ArcgisHttpClient {
  return activeClient;
}
