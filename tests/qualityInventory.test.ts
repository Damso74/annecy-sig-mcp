import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createLayerMetadataRunCache } from "../src/arcgis/metadataCache.js";
import { buildInventoryLayerRow } from "../src/inventory/buildLayerInventoryRow.js";
import { inventoryDiagnostic, pushInventoryWarning, type InventoryDiagnostic } from "../src/inventory/inventoryDiagnostics.js";
import {
  getDateKeysForInventory,
  getInventoryFieldsForMode,
  getReadableKeysForInventory,
  preparePropsForInventoryStats,
} from "../src/inventory/inventoryFields.js";
import { resolveInventoryLayerEntries } from "../src/inventory/inventoryResolution.js";
import {
  dateFreshnessProxy,
  deriveGeometryStatus,
  fillRate,
  nullRateOnKeys,
  nullRateSummary,
} from "../src/inventory/inventorySampling.js";
import { getLayerEntry, type LayerRegistryEntry } from "../src/registry.js";
import { AppError } from "../src/utils/errors.js";
import { countMatcher, installMockArcgisClient, metaMatcher, queryMatcher } from "./helpers/mockArcgisClient.js";

const statistics = JSON.parse(readFileSync(new URL("./fixtures/quality/inventory-statistics.json", import.meta.url), "utf8")) as {
  rows: Record<string, unknown>[];
  properties: Record<string, unknown>;
};
const responses = JSON.parse(readFileSync(new URL("./fixtures/quality/inventory-layer-responses.json", import.meta.url), "utf8")) as {
  count: { count: number };
  metadata: { geometryType: string; objectIdField: string; capabilities: string; fields: { name: string; type: string }[] };
  sample: { exceededTransferLimit: boolean; features: { geometry: unknown; attributes: Record<string, unknown> }[] };
};

function syntheticEntry(overrides: Partial<LayerRegistryEntry> = {}): LayerRegistryEntry {
  return {
    serviceKey: "fictif",
    servicePath: "FICTIF/MapServer",
    layerId: 0,
    layerName: "Équipement de test",
    visibility: "public",
    riskLevel: "green",
    publicFields: ["objectid", "denomination", "adresse", "created_user", "contact_email"],
    internalFields: ["objectid", "denomination", "adresse", "note_metier", "created_user", "contact_email"],
    description: "Fixture synthétique",
    useCases: [],
    ...overrides,
  };
}

describe("qualité inventaire — diagnostics", () => {
  it("conserve l'ordre et les détails lorsque plusieurs avertissements s'accumulent", () => {
    const warnings = ["Diagnostic antérieur"];
    const diagnostics: InventoryDiagnostic[] = [];
    const failed = inventoryDiagnostic("COUNT_FAILED", "warning", "Comptage simulé indisponible", { layerId: 5 });
    const empty = inventoryDiagnostic("SAMPLE_EMPTY", "info", "Échantillon simulé vide");
    pushInventoryWarning(warnings, diagnostics, failed);
    pushInventoryWarning(warnings, diagnostics, empty);
    expect(diagnostics).toEqual([
      { code: "COUNT_FAILED", severity: "warning", message: "Comptage simulé indisponible", details: { layerId: 5 } },
      { code: "SAMPLE_EMPTY", severity: "info", message: "Échantillon simulé vide", details: undefined },
    ]);
    expect(warnings).toEqual(["Diagnostic antérieur", ...diagnostics.map(diagnostic => diagnostic.message)]);
  });
});

describe("qualité inventaire — sélection des champs", () => {
  it("normalise la casse avant les statistiques et retire les champs personnels même autorisés", () => {
    expect(preparePropsForInventoryStats(statistics.properties, syntheticEntry(), "public")).toEqual({
      objectid: 7, denomination: "Équipement fictif", adresse: "Secteur de test",
    });
    expect(preparePropsForInventoryStats(statistics.properties, syntheticEntry(), "internal")).toEqual({
      objectid: 7, denomination: "Équipement fictif", adresse: "Secteur de test", note_metier: "Valeur interne fictive",
    });
    expect(statistics.properties).toHaveProperty("CREATED_USER", "identité factice");
  });

  it("renvoie des listes indépendantes du registre dans les deux modes", () => {
    const entry = syntheticEntry();
    const fields = getInventoryFieldsForMode(entry, "internal");
    fields.publicFields.length = 0;
    fields.internalFields!.push("intrus");
    expect(entry.publicFields).toContain("denomination");
    expect(entry.internalFields).not.toContain("intrus");
    expect(getInventoryFieldsForMode(entry, "public")).not.toHaveProperty("internalFields");
  });

  it("privilégie les mappings lisibles en les nettoyant et en dédupliquant la casse", () => {
    const entry = syntheticEntry({ semanticMappings: {
      labelField: " TITLE ", addressField: "title", categoryField: " CATEGORY ", phoneField: "PHONE",
    } });
    expect(getReadableKeysForInventory(entry)).toEqual(["title", "category"]);
  });

  it("retombe sur les défauts du service puis sur les clés génériques", () => {
    const entry = syntheticEntry({ serviceKey: "equipements" });
    const readable = getReadableKeysForInventory(entry);
    expect(readable).toEqual(["denomination", "adresse", "categorie"]);
    readable.pop();
    expect(getReadableKeysForInventory(entry)).toEqual(["denomination", "adresse", "categorie"]);
    expect(getReadableKeysForInventory(syntheticEntry())).toEqual(["denomination", "adresse"]);
  });

  it("privilégie la paire de dates complète puis l'horaire, sans créer de paire incomplète", () => {
    expect(getDateKeysForInventory(syntheticEntry({ semanticMappings: {
      startDateField: " START ", endDateField: "END", scheduleField: "HOURS",
    } }))).toEqual(["start", "end"]);
    expect(getDateKeysForInventory(syntheticEntry({ semanticMappings: {
      startDateField: "START", scheduleField: " HOURS ",
    } }))).toEqual(["hours"]);
    expect(getDateKeysForInventory(syntheticEntry({ serviceKey: "travaux" }))).toEqual(["ac_date_debut", "ac_date_fin"]);
    expect(getDateKeysForInventory(syntheticEntry())).toEqual(["horaire"]);
  });
});

describe("qualité inventaire — résolution des couches", () => {
  it("déduplique les cibles explicites et par service sans perdre l'ordre demandé", () => {
    const entries = resolveInventoryLayerEntries("public", undefined, [
      { serviceKey: "equipements", layerId: 5 },
      { serviceKey: "equipements" },
      { serviceKey: "equipements", layerId: 5 },
    ]);
    expect(entries[0]).toBe(getLayerEntry("equipements", 5));
    expect(entries.slice(1).map(entry => entry.layerId)).toEqual(
      resolveInventoryLayerEntries("public", ["equipements"], undefined).filter(entry => entry.layerId !== 5).map(entry => entry.layerId),
    );
    expect(new Set(entries.map(entry => `${entry.serviceKey}/${entry.layerId}`)).size).toBe(entries.length);
  });

  it("une liste explicite de cibles vide n'inventorie aucune couche", () => {
    expect(resolveInventoryLayerEntries("public", undefined, [])).toEqual([]);
  });

  it("refuse aussi des filtres mutuellement exclusifs tous deux vides", () => {
    expect(() => resolveInventoryLayerEntries("public", [], [])).toThrowError(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });

  it.each([
    ["service inconnu", [{ serviceKey: "fictif" }], "NOT_FOUND"],
    ["couche inconnue", [{ serviceKey: "equipements", layerId: 99999 }], "NOT_FOUND"],
    ["couche interne", [{ serviceKey: "travaux", layerId: 3 }], "FORBIDDEN"],
  ] as const)("refuse une cible %s", (_label, targets, code) => {
    expect(() => resolveInventoryLayerEntries("public", undefined, [...targets])).toThrowError(expect.objectContaining({ code }));
  });

  it("le filtrage par service conserve la frontière public/interne", () => {
    expect(resolveInventoryLayerEntries("public", ["travaux"], undefined)).toEqual([]);
    expect(resolveInventoryLayerEntries("internal", undefined, [{ serviceKey: "travaux", layerId: 3 }])).toEqual([getLayerEntry("travaux", 3)]);
    expect(() => resolveInventoryLayerEntries("internal", ["fictif"], undefined)).toThrowError(expect.objectContaining({ code: "NOT_FOUND" }));
  });
});

describe("qualité inventaire — ratios de l'échantillon", () => {
  it("considère zéro et faux comme remplis et conserve les taux complémentaires", () => {
    const keys = ["label", "address", "capacity", "open"];
    expect(fillRate(statistics.rows, keys)).toBeCloseTo(0.75);
    expect(nullRateOnKeys(statistics.rows, keys)).toBeCloseTo(0.25);
    expect(fillRate(statistics.rows, keys) + nullRateOnKeys(statistics.rows, keys)).toBeCloseTo(1);
    expect(nullRateSummary(statistics.rows, keys)).toEqual({ label: 0.333, address: 0.667 });
    expect(dateFreshnessProxy(statistics.rows, ["schedule"])).toBeCloseTo(1 / 3);
  });

  it.each([{ keys: [] }, { keys: ["label"] }])("ne déduit aucun taux d'un échantillon vide, clés $keys", ({ keys }) => {
    expect(fillRate([], keys)).toBe(0);
    expect(nullRateOnKeys([], keys)).toBe(0);
    expect(nullRateSummary([], keys)).toEqual({});
    expect(dateFreshnessProxy([], keys)).toBe(0);
  });

  it("ne déduit aucun taux lorsqu'aucune clé n'est sélectionnée", () => {
    expect(fillRate(statistics.rows, [])).toBe(0);
    expect(nullRateOnKeys(statistics.rows, [])).toBe(0);
    expect(nullRateSummary(statistics.rows, [])).toEqual({});
  });

  it.each(["empty", "failed"] as const)("la géométrie reste inconnue si le statut est %s", status => {
    expect(deriveGeometryStatus(status, [{ geometry: { type: "Point", coordinates: [0, 0] } }])).toBe("unknown");
  });

  it("distingue l'absence d'échantillon, l'absence de géométrie et une géométrie utile", () => {
    expect(deriveGeometryStatus("ok", [])).toBe("unknown");
    expect(deriveGeometryStatus("ok", [{ geometry: null }, { geometry: { type: "Point", coordinates: [] } }])).toBe("missing");
    expect(deriveGeometryStatus("ok", [{ geometry: null }, { geometry: { type: "Point", coordinates: [0, 0] } }])).toBe("present");
  });

  it("Q-INV-01 — un polygone vide ne doit pas compter comme géométrie présente", () => {
    expect(deriveGeometryStatus("ok", [{ geometry: { type: "Polygon", coordinates: [] } }])).toBe("missing");
  });

  it.each([
    { type: "Point", coordinates: [] },
    { type: "MultiPoint", coordinates: [] },
    { type: "LineString", coordinates: [] },
    { type: "MultiLineString", coordinates: [] },
    { type: "Polygon", coordinates: [[]] },
    { type: "MultiPolygon", coordinates: [] },
    { type: "MultiPolygon", coordinates: [[[]]] },
    { type: "GeometryCollection", geometries: [] },
    { type: "GeometryCollection", geometries: [{ type: "Polygon", coordinates: [[]] }] },
  ])("Q-INV-01 — la géométrie vide $type ne compte pas comme présente", geometry => {
    expect(deriveGeometryStatus("ok", [{ geometry }])).toBe("missing");
  });

  it.each([
    { type: "Point", coordinates: [0, 0] },
    { type: "MultiPoint", coordinates: [[0, 0]] },
    { type: "LineString", coordinates: [[0, 0], [1, 1]] },
    { type: "MultiLineString", coordinates: [[], [[0, 0], [1, 1]]] },
    { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
    { type: "MultiPolygon", coordinates: [[], [[[0, 0], [1, 0], [1, 1], [0, 0]]]] },
    { type: "GeometryCollection", geometries: [{ type: "Point", coordinates: [0, 0] }] },
    { x: 0, y: 0 },
  ])("Q-INV-01 — conserve une géométrie non vide %#", geometry => {
    expect(deriveGeometryStatus("ok", [{ geometry }])).toBe("present");
  });
});

describe("qualité inventaire — construction d'une ligne", () => {
  const entry = getLayerEntry("equipements", 5)!;
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  function install(overrides: { metadata?: unknown; count?: unknown; sample?: unknown; metadataError?: Error } = {}) {
    const installed = installMockArcgisClient([
      { match: metaMatcher(entry.servicePath, entry.layerId), body: overrides.metadata ?? responses.metadata, throwError: overrides.metadataError },
      { match: countMatcher(entry.servicePath, entry.layerId), body: overrides.count ?? responses.count },
      { match: queryMatcher(entry.servicePath, entry.layerId), body: overrides.sample ?? responses.sample },
    ]);
    restore = installed.restore;
    return installed.client;
  }

  function build(fast = false) {
    return buildInventoryLayerRow(entry, {
      cfg: loadConfig(), mode: "public", fast, effectiveSampleLimit: fast ? 1 : 2,
      overlapLayerQueries: false, samplingMode: fast ? "fast" : "standard", metaCache: createLayerMetadataRunCache(),
    });
  }

  it("conserve les statistiques utiles quand des champs du registre manquent et signale la limite de transfert", async () => {
    const client = install();
    const row = await build();
    expect(row).toMatchObject({ count: 2, sampleReturned: 2, sampleStatus: "ok", sampleFallbackUsed: "registry_valid", geometryStatus: "present" });
    expect(row.nullRateSummary).toMatchObject({ denomination: 0.5, horaire: 0.5 });
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).toEqual(["FIELD_REGISTRY_MISSING", "TRANSFER_LIMIT_WARNING"]);
    expect(row.warnings).toEqual(row.diagnostics.map(diagnostic => diagnostic.message));
    expect(row.fields).not.toHaveProperty("internalFields");
    expect(client.callCount()).toBe(3);
    const sampleUrl = new URL(client.calls()[2]!);
    expect(sampleUrl.searchParams.get("outFields")).toBe("OBJECTID,DENOMINATION,ADRESSE,HORAIRE");
    expect(sampleUrl.searchParams.get("resultRecordCount")).toBe("2");
  });

  it("ne tente ni comptage ni échantillon si les métadonnées échouent", async () => {
    const client = install({ metadataError: new AppError("ARCGIS_ERROR", "Métadonnées simulées indisponibles") });
    const row = await build(true);
    expect(client.callCount()).toBe(1);
    expect(row).toMatchObject({ count: null, sampleReturned: 0, sampleStatus: "failed", geometryStatus: "unknown", samplingMode: "fast" });
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).toEqual(["METADATA_FAILED", "FAST_MODE_LIMITED_SAMPLE"]);
    expect(row.semanticValidation.missingEssentialMappings.length).toBeGreaterThan(0);
    expect(row.sampleError).toContain("Métadonnées simulées indisponibles");
    expect(row.warnings).toEqual(row.diagnostics.map(diagnostic => diagnostic.message));
  });

  it("une erreur de comptage n'efface pas un échantillon exploitable", async () => {
    install({ count: { error: { code: 503, message: "Erreur fournisseur factice" } } });
    const row = await build();
    expect(row).toMatchObject({ count: null, sampleReturned: 2, sampleStatus: "ok", geometryStatus: "present" });
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).toContain("COUNT_FAILED");
    expect(JSON.stringify(row)).not.toContain("Erreur fournisseur factice");
  });

  it("n'essaie pas les fallbacks après un échantillon vide", async () => {
    const client = install({ sample: { type: "FeatureCollection", features: [] } });
    const row = await build();
    expect(client.callCount()).toBe(3);
    expect(row).toMatchObject({ count: 2, sampleStatus: "empty", geometryStatus: "unknown", sampleReturned: 0 });
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).toContain("SAMPLE_EMPTY");
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).not.toContain("GEOMETRY_MISSING");
  });

  it("distingue un échantillon sans géométrie d'un échec de requête", async () => {
    install({ sample: { features: responses.sample.features.map(feature => ({ ...feature, geometry: null })) } });
    const row = await build();
    expect(row).toMatchObject({ sampleStatus: "ok", geometryStatus: "missing", hasGeometryInSample: false, sampleReturned: 2 });
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).toContain("GEOMETRY_MISSING");
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).not.toContain("SAMPLE_FAILED");
  });

  it("une couche sans capacité Query reste inventoriable sans lancer l'échantillon", async () => {
    const client = install({ metadata: { ...responses.metadata, capabilities: "Map" } });
    const row = await build();
    expect(client.callCount()).toBe(2);
    expect(row).toMatchObject({ count: 2, sampleStatus: "failed", sampleFallbackUsed: "none", geometryStatus: "unknown" });
    expect(row.sampleError).toContain("sans capacité Query");
    expect(row.diagnostics.map(diagnostic => diagnostic.code)).toContain("SAMPLE_FAILED");
  });
});
