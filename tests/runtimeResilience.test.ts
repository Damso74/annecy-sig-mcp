import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearArcgisHttpCache, networkArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { UpstashRedisRateLimitStore } from "../src/runtime/rateLimit.js";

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
  const store = new UpstashRedisRateLimitStore(redisBase, randomUUID());

  it("arrondit l’expiration initiale à la seconde supérieure", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ result: 1 }));
    fetchMock.mockResolvedValueOnce(Response.json({ result: 1 }));

    await expect(store.increment("quota", 1_500)).resolves.toEqual({ count: 1, resetAt: now + 1_500 });
    expect(fetchMock).toHaveBeenNthCalledWith(2, redisBase + "/expire/quota/2", expect.objectContaining({ method: "POST" }));
  });

  it.each([[400, 400], [-1, 1_500]] as const)("calcule la réinitialisation avec un PTTL de %i", async (pttl, delay) => {
    fetchMock.mockResolvedValueOnce(Response.json({ result: 2 }));
    fetchMock.mockResolvedValueOnce(Response.json({ result: pttl }));

    await expect(store.increment("quota", 1_500)).resolves.toEqual({ count: 2, resetAt: now + delay });
    expect(fetchMock).toHaveBeenNthCalledWith(2, redisBase + "/pttl/quota", expect.any(Object));
  });

  it.each([
    ["un statut indisponible", () => Promise.resolve(new Response(null, { status: 503 }))],
    ["une erreur de transport", () => Promise.reject(new Error("Redis indisponible"))],
  ] as const)("journalise le mode dégradé après %s", async (_kind, response) => {
    fetchMock.mockImplementationOnce(response);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(store.increment("quota", 1_500)).resolves.toEqual({ count: 1, resetAt: now + 1_500 });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('"event":"rate_limit.store_error"'));
  });
});
