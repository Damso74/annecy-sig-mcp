import { deferred } from "./helpers/deferred.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { handleHttpMcpRequest } from "../src/runtime/httpHandler.js";
import { getRateLimitStoreType, setRateLimitStoreForTests } from "../src/runtime/rateLimit.js";

const redis = "https://redis.example.test";
const config = loadConfig();
const options = { config: { ...config, remote: { ...config.remote, rateLimitEnabled: true, rateLimitIpPerMinute: 1 } } };

function listTools() {
  return handleHttpMcpRequest(new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), options);
}

function configureRedis() {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", redis);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", randomUUID());
}

beforeEach(() => {
  for (const key of ["VERCEL", "VERCEL_ENV", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) {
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
});

it.each(["production", "preview"])("refuse le mode hébergé %s sans backend partagé", async mode => {
  if (mode === "production") vi.stubEnv("NODE_ENV", mode);
  else vi.stubEnv("VERCEL_ENV", mode);
  const response = await listTools();
  expect(response.status).toBe(503);
  expect(response.headers.has("retry-after")).toBe(false);
  expect(await response.json()).toMatchObject({ error: { code: -32031, message: expect.stringContaining("Contactez l’assistance") } });
  expect(getRateLimitStoreType()).toBe("unavailable");
});

it("signale une configuration Redis partielle en local", async () => {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", redis);
  expect((await listTools()).status).toBe(503);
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
