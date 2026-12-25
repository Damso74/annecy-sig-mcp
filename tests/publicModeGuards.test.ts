import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearArcgisHttpCache, networkArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { getLayerEntry } from "../src/registry.js";
import { runInventoryAllLayers } from "../src/tools/inventoryAllLayers.js";
import { runDetectDataQualityIssues } from "../src/tools/quality.js";

/**
 * Garanties annoncées dans SECURITY.md (§2, §3, §5), vérifiées hors réseau.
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

describe("Adresses ArcGIS autorisées", () => {
  it("accepte une adresse située sous ANNECY_SIG_BASE_URL", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    await networkArcgisHttpClient.getJson(`${cfg.annecySigBaseUrl}/FLUX/MapServer?f=pjson`, cfg);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["remontée de dossier", "/../../autre-dossier?f=json"],
    ["remontée de dossier encodée", "/%2e%2e/%2e%2e/autre-dossier?f=json"],
    ["dossier voisin de même préfixe", "-voisin/MapServer?f=json"],
  ])("refuse une adresse hors du préfixe : %s", async (_label, suffix) => {
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));
    const outcome = await networkArcgisHttpClient.getJson(`${cfg.annecySigBaseUrl}${suffix}`, cfg)
      .then(() => "acceptée", (error: { code?: string }) => error.code);
    expect(outcome).toBe("FORBIDDEN");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Champs demandés et restitués en mode public", () => {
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

  it("le rapport de qualité ignore les colonnes non demandées renvoyées par ArcGIS", async () => {
    const internalField = entry.internalFields.find(name => !publicFields.has(name.toLowerCase()))!;
    fetchMock.mockResolvedValueOnce(Response.json({
      type: "FeatureCollection",
      features: [{ geometry: null, properties: { objectid: 1, adresse: "rue fictive", [internalField]: "fictif" } }],
    }));

    const report = await runDetectDataQualityIssues(cfg, { serviceKey: SERVICE, layerId: LAYER, mode: "public" });

    expect(Object.keys(report.nullRateByField)).toContain("adresse");
    expect(Object.keys(report.nullRateByField).filter(name => !publicFields.has(name))).toEqual([]);
  });
});
