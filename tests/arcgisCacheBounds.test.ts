import { afterEach, expect, it, vi } from "vitest";
import { clearArcgisHttpCache, getArcgisHttpStats, networkArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";

const config = loadConfig();
const getJson = (name: string) => networkArcgisHttpClient.getJson(`${config.annecySigBaseUrl}/${name}`, config);

afterEach(() => {
  clearArcgisHttpCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("libère les entrées expirées même sans nouvelle requête", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ sample: true })));
  const scoped = { ...config, arcgisCacheTtlMs: 100, arcgisMetadataCacheTtlMs: 30 };
  await networkArcgisHttpClient.getJson(config.annecySigBaseUrl + "/query", scoped);
  await networkArcgisHttpClient.getJson(config.annecySigBaseUrl + "/5?f=pjson", scoped);
  expect(getArcgisHttpStats().cacheSize).toBe(2);
  await vi.advanceTimersByTimeAsync(30);
  expect(getArcgisHttpStats().cacheSize).toBe(1);
  await vi.advanceTimersByTimeAsync(70);
  expect(getArcgisHttpStats().cacheSize).toBe(0);
});

it("évince la réponse la moins récemment utilisée au-delà de 128 entrées", async () => {
  const fetchMock = vi.fn(async () => Response.json({ sample: true }));
  vi.stubGlobal("fetch", fetchMock);
  for (let i = 0; i < 128; i++) await getJson(String(i));
  await getJson("0");
  await getJson("128");
  expect(getArcgisHttpStats().cacheSize).toBe(128);
  await getJson("0");
  expect(fetchMock).toHaveBeenCalledTimes(129);
  await getJson("1");
  expect(fetchMock).toHaveBeenCalledTimes(130);
});

it("évince des réponses avant que le volume JSON cumulé dépasse 16 Mio", async () => {
  const body = JSON.stringify("x".repeat(6 * 1024 * 1024));
  const fetchMock = vi.fn(async () => new Response(body));
  vi.stubGlobal("fetch", fetchMock);
  for (const key of ["a", "b", "c"]) await getJson(key);
  expect(getArcgisHttpStats().cacheSize).toBe(2);
  await getJson("b");
  expect(fetchMock).toHaveBeenCalledTimes(3);
  await getJson("a");
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it("empêche une réponse en cours de repeupler un cache réinitialisé", async () => {
  let respond!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { respond = resolve; })));
  const pending = getJson("during-reset");
  clearArcgisHttpCache();
  respond(Response.json({ sample: true }));
  await expect(pending).resolves.toEqual({ sample: true });
  expect(getArcgisHttpStats().cacheSize).toBe(0);
});
