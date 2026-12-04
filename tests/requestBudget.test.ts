import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { handleHttpMcpRequest } from "../src/runtime/httpHandler.js";
import { InMemoryRateLimitStore, setRateLimitStoreForTests } from "../src/runtime/rateLimit.js";

const config = loadConfig();
const remote = { ...config.remote, requestTimeoutMs: 200, heavyToolTimeoutMs: 35, rateLimitEnabled: false };
const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const call = (name: string, args: object = {}) => ({
  jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args },
});

function send(body: BodyInit) {
  const init = {
    method: "POST", body, duplex: "half",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  };
  return new Request("http://localhost/api/mcp", init);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRateLimitStoreForTests(null);
});

it("lit un corps JSON une seule fois jusqu’au transport MCP", async () => {
  const req = send(JSON.stringify(list));
  const read = vi.spyOn(req.body!, "getReader");
  const clone = vi.spyOn(req, "clone");
  expect((await handleHttpMcpRequest(req, { config: { ...config, remote } })).status).toBe(200);
  expect(read).toHaveBeenCalledTimes(1);
  expect(clone).not.toHaveBeenCalled();
});

it("borne le flux en octets sans Content-Length", async () => {
  const req = send(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode("é".repeat(128 * 1024 + 1)));
    controller.close();
  } }));
  const response = await handleHttpMcpRequest(req, { config: { ...config, remote } });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ error: { code: -32000, message: expect.stringContaining("256 Kio") } });
});

it("donne une action claire pour un corps JSON illisible", async () => {
  const response = await handleHttpMcpRequest(send("{"), { config: { ...config, remote } });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: -32700, message: expect.stringContaining("Vérifiez sa syntaxe") } });
});

it("annule la lecture du corps à l’expiration du budget global", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const response = handleHttpMcpRequest(send(new ReadableStream({ cancel })), { config: { ...config, remote } });
  await vi.advanceTimersByTimeAsync(200);
  const result = await response;
  expect(result.status).toBe(504);
  expect(await result.json()).toMatchObject({ error: { code: -32030, message: expect.stringContaining("puis réessayez") } });
  expect(cancel).toHaveBeenCalledOnce();
});

it("propage le budget lourd jusqu’à l’appel ArcGIS d’un lot", async () => {
  vi.useFakeTimers();
  let onFetch!: (signal: AbortSignal) => void;
  const fetchStarted = new Promise<AbortSignal>(resolve => { onFetch = resolve; });
  vi.stubGlobal("fetch", vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
    const signal = init.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    onFetch(signal);
  })));
  const req = send(JSON.stringify([list, call("inventory_all_layers", { serviceKeys: ["equipements"] })]));
  const response = handleHttpMcpRequest(req, { config: { ...config, remote } });
  const signal = await fetchStarted;
  await vi.advanceTimersByTimeAsync(35);
  expect((await response).status).toBe(504);
  expect(signal.aborted).toBe(true);
});

it("facture chaque appel lourd d’un lot au quota horaire", async () => {
  setRateLimitStoreForTests(new InMemoryRateLimitStore());
  const req = send(JSON.stringify([call("inventory_all_layers"), { ...call("inventory_all_layers"), id: 3 }]));
  const scoped = { ...remote, rateLimitEnabled: true, rateLimitHeavyToolPerHour: 1 };
  expect((await handleHttpMcpRequest(req, { config: { ...config, remote: scoped } })).status).toBe(429);
});
