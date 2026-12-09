import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearArcgisHttpCache } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { handleHttpMcpRequest } from "../src/runtime/httpHandler.js";
import { InMemoryRateLimitStore, setRateLimitStoreForTests } from "../src/runtime/rateLimit.js";
import { deferred } from "./helpers/deferred.js";

const config = loadConfig();
const remote = {
  ...config.remote, publicReadToken: undefined, rateLimitEnabled: true,
  rateLimitIpPerMinute: 100, rateLimitGlobalPerMinute: 100, rateLimitHeavyToolPerHour: 100,
};
const call = (id: number, name = "count_layer") => ({
  jsonrpc: "2.0", id, method: "tools/call",
  params: { name, arguments: { serviceKey: "equipements", layerId: 5 } },
});

function send(body: unknown, overrides = {}, signal?: AbortSignal) {
  return handleHttpMcpRequest(new Request("http://localhost/api/mcp", {
    method: "POST", signal,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  }), { config: { ...config, arcgisCacheTtlMs: 0, remote: { ...remote, ...overrides } } });
}

beforeEach(() => {
  setRateLimitStoreForTests(new InMemoryRateLimitStore());
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  clearArcgisHttpCache();
  setRateLimitStoreForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["rateLimitIpPerMinute", "rateLimitGlobalPerMinute"])(
  "SEC-01 : refuse cent outils légers dépassant %s avant tout appel ArcGIS", async quota => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await send(Array.from({ length: 100 }, (_, id) => call(id)), { [quota]: 1 });
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: -32029 } });
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("SEC-01 : facture exactement trois unités pour trois outils légers", async () => {
  const fetchMock = vi.fn(async () => Response.json({ count: 7 }));
  vi.stubGlobal("fetch", fetchMock);
  const limits = { rateLimitIpPerMinute: 3, rateLimitGlobalPerMinute: 3 };
  const response = await send([call(1), call(2), call(3)], limits);
  expect(response.status).toBe(200);
  const results = await response.json() as Array<{ result: { isError?: boolean } }>;
  expect(results).toHaveLength(3);
  expect(results.every(item => !item.result.isError)).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect((await send(call(4), limits)).status).toBe(429);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("SEC-01 : conserve une unité pour un outil seul et refuse tout lot de plus de cent messages", async () => {
  const fetchMock = vi.fn(async () => Response.json({ count: 1 }));
  vi.stubGlobal("fetch", fetchMock);
  expect((await send(call(1), { rateLimitIpPerMinute: 1 })).status).toBe(200);
  const response = await send(Array.from({ length: 101 }, (_, id) => call(id)), { rateLimitEnabled: false });
  expect(response.status).toBe(400);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("SEC-01 : au plus quatre outils du lot exécutent leurs appels réseau simultanément", async () => {
  const firstWave = deferred<void>();
  const release = deferred<void>();
  let active = 0;
  let peak = 0;
  let started = 0;
  const fetchMock = vi.fn(async () => {
    active++;
    peak = Math.max(peak, active);
    if (++started === 4) firstWave.resolve();
    await release.promise;
    active--;
    return Response.json({ count: 1 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const response = send(Array.from({ length: 16 }, (_, id) => call(id)), { rateLimitEnabled: false });
  try {
    await firstWave.promise;
    expect(started).toBe(4);
  } finally {
    release.resolve();
  }
  expect((await response).status).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(16);
  expect(peak).toBe(4);
});

it("SEC-01 : annule les outils en attente avec la requête", async () => {
  const firstWave = deferred<void>();
  const controller = new AbortController();
  const fetchMock = vi.fn((_url, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    if (fetchMock.mock.calls.length === 4) firstWave.resolve();
  }));
  vi.stubGlobal("fetch", fetchMock);
  const response = send(Array.from({ length: 16 }, (_, id) => call(id)), { rateLimitEnabled: false }, controller.signal);
  await firstWave.promise;
  controller.abort();
  expect((await response).status).toBe(408);
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it("SEC-01 : borne la réponse cumulée en octets et conserve une réponse pour chaque identifiant", async () => {
  const label = "é".repeat(900_000);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    type: "FeatureCollection", features: [{ type: "Feature", geometry: null,
      properties: { OBJECTID: 1, DENOMINATION: label } }],
  })));
  const response = await send(Array.from({ length: 12 }, (_, id) => call(id, "query_layer")), { rateLimitEnabled: false });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8 * 1024 * 1024);
  const results = JSON.parse(text) as Array<{ id: number; result?: unknown; error?: { code: number } }>;
  expect(results.map(item => item.id).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, id) => id));
  expect(results.some(item => item.result)).toBe(true);
  expect(results.some(item => item.error?.code === -32000)).toBe(true);
});
