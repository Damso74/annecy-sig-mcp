import { deferred } from "./helpers/deferred.js";
import { afterEach, expect, it } from "vitest";
import { setArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { runInventoryAllLayers } from "../src/inventory/runInventory.js";
import { LAYER_REGISTRY, layersVisibleInMode } from "../src/registry.js";

const layers = layersVisibleInMode(LAYER_REGISTRY, "public").slice(0, 6);
const targets = layers.map(({ serviceKey, layerId }) => ({ serviceKey, layerId }));
const cfg = loadConfig();

afterEach(() => setArcgisHttpClient(null));

it.each([3, 6])("traite les couches en ordre avec au plus six appels à concurrence %i", async concurrency => {
  let active = 0;
  let peak = 0;
  const starts: string[] = [];
  const sampleFields: { actual: string | null; expected: string }[] = [];
  const firstWave = deferred<void>();
  const release = deferred<void>();
  setArcgisHttpClient({ async getJson(input) {
    const url = new URL(input);
    const isQuery = url.pathname.endsWith("/query");
    const layer = layers.find(entry => url.pathname.endsWith(`/${entry.servicePath}/${entry.layerId}${isQuery ? "/query" : ""}`));
    if (!layer) throw new Error("Couche absente de la fixture de concurrence.");
    const publicFields = layer.publicFields.map(name => name.toUpperCase());
    if (!isQuery) return {
      capabilities: "Query",
      objectIdField: publicFields.find(name => name === "OBJECTID"),
      geometryType: layer.geometryType,
      fields: publicFields.map(name => ({ name, type: name === "OBJECTID" ? "esriFieldTypeOID" : "esriFieldTypeString" })),
    };
    const count = url.searchParams.get("returnCountOnly") === "true";
    if (!count) sampleFields.push({ actual: url.searchParams.get("outFields"), expected: publicFields.join(",") });
    starts.push(count ? "count" : "sample");
    peak = Math.max(peak, ++active);
    if (starts.length === 6) firstWave.resolve();
    try {
      await release.promise;
      if (count && url.pathname.endsWith(`/${layers[0]!.servicePath}/${layers[0]!.layerId}/query`)) {
        return { error: { code: 503 } };
      }
      return count ? { count: 42 } : { type: "FeatureCollection", features: [] };
    } finally {
      active--;
    }
  } });

  const pending = runInventoryAllLayers(cfg, { mode: "public", concurrency, targets });
  try {
    await firstWave.promise;
    expect(starts).toEqual(concurrency === 3 ? ["count", "sample", "count", "sample", "count", "sample"] : Array(6).fill("count"));
  } finally {
    release.resolve();
  }
  const inventory = await pending;
  expect(peak).toBe(6);
  expect(sampleFields).toHaveLength(layers.length);
  for (const { actual, expected } of sampleFields) expect(actual).toBe(expected);
  expect(inventory.layers.map(({ serviceKey, layerId }) => ({ serviceKey, layerId }))).toEqual(targets);
  expect(inventory.layers[0]).toMatchObject({ count: null, sampleStatus: "empty" });
  expect(inventory.layers[0]!.diagnostics.map(diagnostic => diagnostic.code)).toEqual(
    expect.arrayContaining(["COUNT_FAILED", "SAMPLE_EMPTY"]),
  );
  expect(inventory.layers.slice(1).map(layer => layer.count)).toEqual(Array(5).fill(42));
});
