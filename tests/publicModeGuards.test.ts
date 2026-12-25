import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearArcgisHttpCache } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { getLayerEntry } from "../src/registry.js";
import { runInventoryAllLayers } from "../src/tools/inventoryAllLayers.js";

/**
 * Garantie annoncée dans SECURITY.md (§3), vérifiée hors réseau.
 * Couche de référence : équipements/0, qui a des champs réservés au mode interne.
 */
const SERVICE = "equipements";
const LAYER = 0;

const cfg = loadConfig();
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
  clearArcgisHttpCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearArcgisHttpCache();
});

describe("Champs demandés en mode public", () => {
  const entry = getLayerEntry(SERVICE, LAYER)!;
  const publicFields = new Set(entry.publicFields.map(name => name.toLowerCase()));

  it("l’inventaire ne demande que des champs publics, même après un refus d’ArcGIS", async () => {
    const requested: string[] = [];
    fetchMock.mockImplementation(async input => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/query")) {
        return Response.json({
          objectIdField: "objectid",
          capabilities: "Query",
          fields: [...entry.internalFields].map(name => ({ name, type: "esriFieldTypeString" })),
        });
      }
      if (url.searchParams.has("returnCountOnly")) return Response.json({ count: 1 });
      const outFields = url.searchParams.get("outFields")!;
      requested.push(...outFields.split(","));
      if (outFields !== "*" && outFields !== "objectid") return Response.json({ error: { code: 400 } });
      return Response.json({ features: [{ attributes: { objectid: 1 } }] });
    });

    await runInventoryAllLayers(cfg, { mode: "public", targets: [{ serviceKey: SERVICE, layerId: LAYER }] });

    expect(requested).not.toHaveLength(0);
    expect([...new Set(requested)].filter(name => !publicFields.has(name.toLowerCase()))).toEqual([]);
  });
});
