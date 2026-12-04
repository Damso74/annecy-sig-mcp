import { deferred } from "./helpers/deferred.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig, type AppConfig } from "../src/config.js";
import { handleHttpInternalHealthRequest, handleHttpMcpRequest } from "../src/runtime/httpHandler.js";
import { getRateLimitStoreType, setRateLimitStoreForTests } from "../src/runtime/rateLimit.js";

const redis = "https://redis.example.test";
const adminToken = randomUUID();
const config = loadConfig();
const remote = {
  ...config.remote,
  publicReadToken: undefined,
  adminToken,
  rateLimitEnabled: true,
  rateLimitRequireShared: false,
  rateLimitIpPerMinute: 1,
};
const options = { config: { ...config, remote } };

function listTools(opts: { config: AppConfig } = options) {
  return handleHttpMcpRequest(new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), opts);
}

async function internalStoreType(opts: { config: AppConfig } = options) {
  const response = await handleHttpInternalHealthRequest(new Request("http://localhost/api/health/internal", {
    headers: { authorization: `Bearer ${adminToken}` },
  }), opts);
  expect(response.status).toBe(200);
  return ((await response.json()) as { rateLimit: { storeType: string } }).rateLimit.storeType;
}

function loggedEvents(event: string) {
  return vi.mocked(console.error).mock.calls
    .flatMap(([line]) => {
      try {
        return [JSON.parse(String(line)) as { event?: string; level?: string; reason?: string }];
      } catch {
        return [];
      }
    })
    .filter(entry => entry.event === event);
}

function configureRedis() {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", redis);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", randomUUID());
}

beforeEach(() => {
  for (const key of ["VERCEL", "VERCEL_ENV", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "MCP_RATE_LIMIT_REQUIRE_SHARED"]) {
    vi.stubEnv(key, undefined);
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  setRateLimitStoreForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("garde un quota mémoire pour le développement local", async () => {
  vi.stubEnv("NODE_ENV", "development");
  expect((await listTools()).status).toBe(200);
  expect(getRateLimitStoreType()).toBe("memory");
  expect(loggedEvents("rate_limit.memory_fallback")).toHaveLength(0);
});

it.each(["production", "preview"])("se replie sur le quota mémoire en mode hébergé %s sans Redis", async mode => {
  if (mode === "production") vi.stubEnv("NODE_ENV", mode);
  else vi.stubEnv("VERCEL_ENV", mode);
  expect(loadConfig().remote.rateLimitRequireShared).toBe(false);
  const fetchMock = vi.fn(async () => { throw new Error("réseau interdit"); });
  vi.stubGlobal("fetch", fetchMock);
  expect((await listTools()).status).toBe(200);
  expect((await listTools()).status).toBe(429);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await internalStoreType()).toBe("memory");
  expect(loggedEvents("rate_limit.memory_fallback")).toEqual([
    expect.objectContaining({ level: "warn", reason: "missing" }),
  ]);
});

it("expose le quota mémoire dès le premier appel à la santé interne en hébergé", async () => {
  vi.stubEnv("VERCEL_ENV", "production");
  expect(await internalStoreType()).toBe("memory");
});

it("refuse le mode hébergé sans Redis quand MCP_RATE_LIMIT_REQUIRE_SHARED=true", async () => {
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("MCP_RATE_LIMIT_REQUIRE_SHARED", "true");
  const strict = loadConfig();
  expect(strict.remote.rateLimitRequireShared).toBe(true);
  const strictOptions = { config: { ...config, remote: { ...remote, rateLimitRequireShared: strict.remote.rateLimitRequireShared } } };
  const response = await listTools(strictOptions);
  expect(response.status).toBe(503);
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toMatchObject({ error: { code: -32031, message: expect.stringContaining("Contactez l’assistance") } });
  expect(getRateLimitStoreType()).toBe("unavailable");
  expect(await internalStoreType(strictOptions)).toBe("unavailable");
  expect(loggedEvents("rate_limit.memory_fallback")).toHaveLength(0);
});

it.each([
  ["local", "development"],
  ["hébergé", "production"],
])("signale une configuration Redis partielle en %s", async (_label, nodeEnv) => {
  vi.stubEnv("NODE_ENV", nodeEnv);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", redis);
  expect((await listTools()).status).toBe(503);
  expect(getRateLimitStoreType()).toBe("unavailable");
  expect(loggedEvents("rate_limit.store_error")).toEqual([expect.objectContaining({ reason: "invalid" })]);
  expect(loggedEvents("rate_limit.memory_fallback")).toHaveLength(0);
});

it("expose le backend Redis simulé dans la santé interne en mode hébergé", async () => {
  vi.stubEnv("VERCEL_ENV", "production");
  configureRedis();
  const fetchMock = vi.fn(async () => Response.json({ result: [1, 60_000] }));
  vi.stubGlobal("fetch", fetchMock);
  expect(await internalStoreType()).toBe("upstash");
  expect(fetchMock).not.toHaveBeenCalled();
  expect((await listTools()).status).toBe(200);
  expect(fetchMock).toHaveBeenCalled();
  expect(loggedEvents("rate_limit.memory_fallback")).toHaveLength(0);
});

it("refuse quand Redis tombe en panne puis reprend avec le même backend", async () => {
  configureRedis();
  vi.useFakeTimers({ toFake: ["performance"] });
  const probe = deferred<Response>();
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(probe.promise)
    .mockImplementation(async () => Response.json({ result: [1, 60_000] }));
  vi.stubGlobal("fetch", fetchMock);
  const unavailable = await listTools();
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("retry-after")).toBe("2");
  expect(unavailable.headers.get("access-control-expose-headers")).toBe("Retry-After");
  expect(await unavailable.json()).toMatchObject({ error: { code: -32031, message: expect.stringContaining("Réessayez") } });
  expect((await listTools()).status).toBe(503);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(2_000);
  const resumed = listTools();
  const other = await listTools();
  expect(other.status).toBe(503);
  expect(other.headers.get("retry-after")).toBe("1");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  probe.resolve(Response.json({ result: [1, 60_000] }));
  expect((await resumed).status).toBe(200);
  expect(getRateLimitStoreType()).toBe("upstash");
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([redis, redis, redis]);
});

it("conserve le même compteur après réinitialisation de l’instance HTTP", async () => {
  configureRedis();
  const counts = new Map<string, number>();
  vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
    const [, , , key] = JSON.parse(String(init.body)) as [string, string, number, string];
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return Response.json({ result: [count, 60_000] });
  }));
  expect((await listTools()).status).toBe(200);
  setRateLimitStoreForTests(null);
  expect((await listTools()).status).toBe(429);
});
