import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { loadConfig } from "../src/config.js";
import { LAYER_REGISTRY, layersVisibleInMode } from "../src/registry.js";
import { handleHttpMcpRequest } from "../src/runtime/httpHandler.js";
import { HEAVY_TOOL_NAMES, tools } from "../src/tools/catalog.js";

// Lancer avec node --import tsx scripts/bench-inventory.ts.
// ArcGIS est simulé en mémoire. Chaque appel attend 15 ms et le cache est désactivé.
const origin = "https://arcgis.example.test";
const servicePrefix = "/rest/services/";
const delayMs = 15;
const runs = 11;
const concurrency = 3;
const layers = layersVisibleInMode(LAYER_REGISTRY, "public");
const config = loadConfig();
const cfg = {
  ...config,
  annecySigBaseUrl: origin + servicePrefix.slice(0, -1),
  allowedHost: new URL(origin).hostname,
  arcgisCacheTtlMs: 0,
  arcgisMetadataCacheTtlMs: 0,
  remote: { ...config.remote, publicOnly: true, publicReadToken: undefined, rateLimitEnabled: false },
};

const fixtures = new Map(layers.map(layer => {
  const oid = layer.publicFields.find(field => field.toLowerCase() === "objectid") ?? "OBJECTID";
  const fields = [...new Set([oid, ...layer.publicFields])];
  return [`${servicePrefix}${layer.servicePath}/${layer.layerId}`, {
    metadata: {
      name: "Couche fictive", capabilities: "Query", geometryType: "esriGeometryPoint", objectIdField: oid,
      fields: fields.map(name => ({ name, type: name === oid ? "esriFieldTypeOID" : "esriFieldTypeString" })),
    },
    features: Array.from({ length: 12 }, (_, i) => ({
      type: "Feature", geometry: { type: "Point", coordinates: [i * 0.001, 0] },
      properties: Object.fromEntries(fields.map(name => [name, name === oid ? i + 1 : `Valeur fictive ${i}`])),
    })),
  }] as const;
}));

let active = 0;
let peak = 0;
let calls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(String(input));
  const query = url.pathname.endsWith("/query");
  const fixture = fixtures.get(url.pathname.replace(/\/query$/, ""));
  if (url.origin !== origin || !fixture) throw new Error("Appel synthétique inattendu");
  calls++;
  peak = Math.max(peak, ++active);
  try {
    await pause(delayMs, undefined, { signal: options?.signal ?? undefined });
    if (!query) return Response.json(fixture.metadata);
    if (url.searchParams.get("returnCountOnly") === "true") return Response.json({ count: 50 });
    return Response.json({ type: "FeatureCollection", features: fixture.features });
  } finally {
    active--;
  }
};

async function measure(name: string) {
  peak = 0;
  calls = 0;
  const args = { mode: "public", concurrency, sampleLimit: 12 };
  const parameters = name === tools.generateLayerActionPlan.name
    ? { ...args, serviceKey: layers[0]!.serviceKey, layerId: layers[0]!.layerId }
    : args;
  const request = new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name, arguments: name.startsWith("generate_") ? { ...parameters, format: "json", writeOutput: false } : parameters,
    } }),
  });
  const start = performance.now();
  const response = await handleHttpMcpRequest(request, { config: cfg });
  const reply = await response.json();
  const ms = performance.now() - start;
  const text = reply.result?.content?.[0]?.text;
  if (!response.ok || reply.result?.isError || typeof text !== "string") throw new Error(`Échec de ${name}`);
  const payload = JSON.parse(text);
  if (payload.format === "json" && typeof payload.body === "string") payload.body = JSON.parse(payload.body);
  const stable = JSON.stringify(payload, (key, value) => key === "runtimeMs" ? undefined : value);
  return { ms, calls, peak, digest: createHash("sha256").update(stable).digest("hex") };
}

try {
  const names = [...HEAVY_TOOL_NAMES];
  const samples = new Map(names.map(name => [name, [] as Awaited<ReturnType<typeof measure>>[]]));
  for (const name of names) await measure(name);
  for (let i = 0; i < runs; i++) {
    for (let j = 0; j < names.length; j++) {
      const name = names[(i + j) % names.length]!;
      samples.get(name)!.push(await measure(name));
    }
  }
  const results = [...samples].map(([name, measurements]) => {
    const times = measurements.map(sample => sample.ms).sort((a, b) => a - b);
    const { calls, peak, digest } = measurements[0]!;
    if (measurements.some(sample => sample.digest !== digest || sample.calls !== calls || sample.peak !== peak)) {
      throw new Error(`Résultats incohérents pour ${name}`);
    }
    return { name, medianMs: Math.round(times[Math.floor(runs / 2)]!), calls, peak, digest };
  }).sort((a, b) => b.medianMs - a.medianMs);
  console.log(JSON.stringify({ runs, concurrency, delayMs, publicLayers: layers.length, results }, null, 2));
} finally {
  globalThis.fetch = originalFetch;
}
