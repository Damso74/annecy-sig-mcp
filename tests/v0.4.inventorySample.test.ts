import { describe, expect, it, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { LayerRegistryEntry } from "../src/registry.js";
import * as client from "../src/arcgis/client.js";
import { fetchInventorySampleWithFallbacks } from "../src/utils/inventorySampleArcgis.js";
import type { RegistryArcgisFieldValidation } from "../src/utils/arcgisFieldValidation.js";

describe("fetchInventorySampleWithFallbacks", () => {
  const cfg = {} as AppConfig;
  const entry = {
    serviceKey: "equipements",
    servicePath: "X/MapServer",
    layerId: 5,
    layerName: "Test",
    visibility: "public",
    riskLevel: "green",
    publicFields: ["objectid"],
    internalFields: ["objectid", "bad_field_only_x"],
    description: "",
    useCases: [],
  } as unknown as LayerRegistryEntry;

  const validation: RegistryArcgisFieldValidation = {
    validFields: ["bad_field_only_x"],
    missingFields: ["bad_field_only_x"],
    ignoredFields: [],
    objectIdField: "OBJECTID",
    geometryType: "esriGeometryPoint",
    supportsQuery: true,
  };

  let spy: MockInstance<typeof client.queryLayerRequest>;

  beforeEach(() => {
    spy = vi.spyOn(client, "queryLayerRequest");
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it("en interne explicite, passe à objectId après échec des champs registre et de *", async () => {
    spy
      .mockRejectedValueOnce(new Error("Failed to execute query"))
      .mockRejectedValueOnce(new Error("Failed to execute query"))
      .mockResolvedValueOnce({
        formatUsed: "json" as const,
        features: [
          {
            geometry: { type: "Point", coordinates: [6.12, 45.9] },
            properties: { OBJECTID: 1 },
          },
        ],
      });

    const r = await fetchInventorySampleWithFallbacks(cfg, entry, 5, validation, "internal");

    expect(r.sampleStatus).toBe("ok");
    expect(r.sampleFallbackUsed).toBe("objectid_only");
    expect(spy).toHaveBeenCalledTimes(3);
    const third = spy.mock.calls[2]?.[0];
    expect(third?.outFields).toBe("OBJECTID");
  });

  it("SEC-03 : en public, ne collecte jamais tous les champs après un échec", async () => {
    spy.mockRejectedValue(new Error("Erreur synthétique ArcGIS"));
    const r = await fetchInventorySampleWithFallbacks(cfg, entry, 5, {
      ...validation, validFields: ["OBJECTID", "contact_prive"],
    });

    expect(r.sampleStatus).toBe("failed");
    expect(spy.mock.calls.map(([params]) => params.outFields)).toEqual(["OBJECTID"]);
  });

  it("SEC-03 : le fallback public ne demande que l’identifiant autorisé", async () => {
    spy.mockRejectedValueOnce(new Error("Erreur synthétique ArcGIS"))
      .mockResolvedValueOnce({ formatUsed: "json", features: [] });
    const r = await fetchInventorySampleWithFallbacks(cfg, {
      ...entry, publicFields: ["objectid", "denomination"],
    }, 5, { ...validation, validFields: ["DENOMINATION"] });

    expect(r.sampleStatus).toBe("empty");
    expect(r.sampleFallbackUsed).toBe("objectid_only");
    expect(spy.mock.calls.map(([params]) => params.outFields)).toEqual(["DENOMINATION", "OBJECTID"]);
  });

  it("SEC-03 : sans champ public valide ni identifiant autorisé, n’émet aucune requête", async () => {
    const r = await fetchInventorySampleWithFallbacks(cfg, {
      ...entry, publicFields: ["denomination"],
    }, 5, { ...validation, validFields: ["contact_prive"] });

    expect(r).toMatchObject({ parsed: null, sampleStatus: "failed", sampleFallbackUsed: "none" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("SEC-03 : ignore le mode interne par défaut de la configuration sans mode explicite", async () => {
    spy.mockRejectedValue(new Error("Erreur synthétique ArcGIS"));
    const r = await fetchInventorySampleWithFallbacks({ ...cfg, defaultMode: "internal" }, entry, 5, {
      ...validation, validFields: [],
    });

    expect(r.sampleStatus).toBe("failed");
    expect(spy.mock.calls.map(([params]) => params.outFields)).toEqual(["OBJECTID"]);
  });
});
