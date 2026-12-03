import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearArcgisHttpCache, networkArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { RateLimitUnavailableError, UpstashRedisRateLimitStore } from "../src/runtime/rateLimit.js";

const arcgisBase = "https://arcgis.example.test/rest/services";
const arcgisConfig = {
  ...loadConfig(),
  annecySigBaseUrl: arcgisBase,
  allowedHost: "arcgis.example.test",
  arcgisMetadataCacheTtlMs: 200,
  arcgisCacheTtlMs: 50,
};
const redisBase = "https://redis.example.test";
const fetchMock = vi.fn<typeof fetch>();
const now = 1_000;

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("Appel réseau inattendu"));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(Date, "now").mockReturnValue(now);
});

afterEach(() => {
  clearArcgisHttpCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Cache HTTP ArcGIS", () => {
  it.each([
    ["métadonnées", "?f=pjson", arcgisConfig.arcgisMetadataCacheTtlMs],
    ["requête", "/query?f=geojson", arcgisConfig.arcgisCacheTtlMs],
  ] as const)("expire au TTL prévu pour %s", async (_kind, suffix, ttl) => {
    const url = arcgisBase + suffix;
    fetchMock.mockResolvedValueOnce(Response.json({ revision: 1 }));
    fetchMock.mockResolvedValueOnce(Response.json({ revision: 2 }));

    expect(await networkArcgisHttpClient.getJson(url, arcgisConfig)).toEqual({ revision: 1 });
    vi.mocked(Date.now).mockReturnValue(now + ttl - 1);
    expect(await networkArcgisHttpClient.getJson(url, arcgisConfig)).toEqual({ revision: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.mocked(Date.now).mockReturnValue(now + ttl);
    expect(await networkArcgisHttpClient.getJson(url, arcgisConfig)).toEqual({ revision: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("relit une requête quand son cache est désactivé", async () => {
    const config = { ...arcgisConfig, arcgisCacheTtlMs: 0 };
    fetchMock.mockResolvedValueOnce(Response.json({ revision: 1 }));
    fetchMock.mockResolvedValueOnce(Response.json({ revision: 2 }));

    expect(await networkArcgisHttpClient.getJson(arcgisBase, config)).toEqual({ revision: 1 });
    expect(await networkArcgisHttpClient.getJson(arcgisBase, config)).toEqual({ revision: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["une réponse hors JSON", () => new Response("indisponible")],
    ["un statut HTTP d’erreur", () => new Response(null, { status: 503 })],
  ] as const)("relance la lecture après %s", async (_kind, response) => {
    fetchMock.mockResolvedValueOnce(response());
    fetchMock.mockResolvedValueOnce(Response.json({ recovered: true }));

    await expect(networkArcgisHttpClient.getJson(arcgisBase, arcgisConfig)).rejects.toMatchObject({
      code: "ARCGIS_ERROR",
    });
    await expect(networkArcgisHttpClient.getJson(arcgisBase, arcgisConfig)).resolves.toEqual({ recovered: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Quota Redis", () => {
  let store: UpstashRedisRateLimitStore;
  beforeEach(() => { store = new UpstashRedisRateLimitStore(redisBase, randomUUID()); });

  it("pose le compteur et son expiration en une commande Redis", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ result: [1, 1_500] }));

    await expect(store.increment("quota", 1_500)).resolves.toEqual({ count: 1, resetAt: now + 1_500 });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(redisBase, expect.objectContaining({ method: "POST" }));
    const command = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(command).toEqual(["EVAL", expect.stringContaining("PEXPIRE"), 1, "quota", 1_500]);
  });

  it.each([400, 0])("calcule la réinitialisation avec un TTL de %i", async ttl => {
    fetchMock.mockResolvedValueOnce(Response.json({ result: [2, ttl] }));

    await expect(store.increment("quota", 1_500)).resolves.toEqual({ count: 2, resetAt: now + ttl });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["un statut indisponible", () => Promise.resolve(new Response(null, { status: 503 }))],
    ["une erreur de transport", () => Promise.reject(new Error("Redis indisponible"))],
    ["un résultat Redis invalide", () => Promise.resolve(Response.json({ result: [1, -1] }))],
    ["une erreur Redis dans une enveloppe HTTP 200", () => Promise.resolve(Response.json({ error: "Redis indisponible", result: [1, 1500] }))],
    ["une enveloppe trop volumineuse", () => Promise.resolve(Response.json({ result: [1, 1500], padding: "a".repeat(4096) }))],
  ] as const)("refuse le quota et journalise %s", async (_kind, response) => {
    fetchMock.mockImplementationOnce(response);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(store.increment("quota", 1_500)).rejects.toBeInstanceOf(RateLimitUnavailableError);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('"event":"rate_limit.store_error"'));
  });

  it("interrompt une lecture Redis bloquée et ne renvoie pas la commande", async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
      const deadline = expect(store.increment("quota", 1_500)).rejects.toMatchObject({ retryAfterSeconds: 2 });
      await vi.advanceTimersByTimeAsync(1_000);
      await deadline;
      expect(cancelled).toBe(true);
      await expect(store.increment("quota", 1_500)).rejects.toBeInstanceOf(RateLimitUnavailableError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("respecte une annulation client sans mettre Redis en période de repli", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, init) => {
      controller.abort();
      init?.signal?.throwIfAborted();
      throw new Error("Annulation manquante");
    });
    fetchMock.mockResolvedValueOnce(Response.json({ result: [1, 1_500] }));
    await expect(store.increment("quota", 1_500, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await expect(store.increment("quota", 1_500)).resolves.toMatchObject({ count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
