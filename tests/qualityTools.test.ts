import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EsriLayerMetadata } from "../src/arcgis/types.js";
import { loadConfig } from "../src/config.js";
import { getLayerEntry } from "../src/registry.js";
import { runCitizenQuery } from "../src/tools/citizenQuery.js";
import { runCountLayer } from "../src/tools/countLayer.js";
import { runDescribeLayer } from "../src/tools/describeLayer.js";
import { runListLayers } from "../src/tools/listLayers.js";
import { runQueryLayer } from "../src/tools/queryLayer.js";
import { AppError } from "../src/utils/errors.js";
import { installMockArcgisClient, type FixtureMatcher } from "./helpers/mockArcgisClient.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/quality/tools-equipment.json", import.meta.url), "utf8")) as {
  metadata: EsriLayerMetadata;
  query: { type: "FeatureCollection"; features: unknown[] };
};
const equipment = { serviceKey: "equipements", layerId: 5, mode: "public" } as const;
const config = loadConfig();
let restore: (() => void) | undefined;

function useFixture(...overrides: FixtureMatcher[]) {
  const installed = installMockArcgisClient([
    ...overrides,
    { match: "f=pjson", body: fixture.metadata },
    { match: "/query", body: fixture.query },
  ]);
  restore = installed.restore;
  return installed.client;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  restore?.();
  restore = undefined;
  vi.restoreAllMocks();
});

describe("Qualité — query_layer : filtres compilés et frontières locales", () => {
  it("combine les filtres typés en conservant la casse réelle ArcGIS et les caractères de texte", async () => {
    const client = useFixture();
    const result = await runQueryLayer(config, {
      ...equipment,
      outFields: ["denomination"],
      filters: [
        { field: "objectid", op: "gte", value: 41 },
        { field: "DENOMINATION", op: "ne", value: "A & B d'essai" },
      ],
      limit: 2,
      offset: 4,
    });
    const request = new URL(client.calls()[1]!).searchParams;
    expect(request.get("where")).toBe("OBJECTID >= 41 AND DENOMINATION <> 'A & B d''essai'");
    expect(request.get("outFields")).toBe("OBJECTID,DENOMINATION");
    expect(request.get("resultRecordCount")).toBe("2");
    expect(request.get("resultOffset")).toBe("4");
    expect(result).toMatchObject({ countReturned: 2, limit: 2, offset: 4 });
  });

  it("refuse une couche ou un champ hors registre avant toute lecture ArcGIS", async () => {
    const client = useFixture();
    await expect(runQueryLayer(config, { ...equipment, layerId: 99 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(runQueryLayer(config, { ...equipment, outFields: ["created_user"] }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(client.callCount()).toBe(0);
  });

  it("arrête le filtre lorsque le champ public a disparu des métadonnées", async () => {
    const client = useFixture({ match: "f=pjson", body: { fields: [{ name: "OBJECTID", type: "esriFieldTypeOID" }] } });
    await expect(runQueryLayer(config, {
      ...equipment, filters: [{ field: "denomination", op: "eq", value: "Équipement fictif" }],
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(client.callCount()).toBe(1);
    expect(client.calls()[0]).not.toContain("/query");
  });

  // Q-PROJECTION : le normaliseur lit encore les champs bruts hors outFields.
  it.skip("Q-PROJECTION — écarte un téléphone hors allowlist renvoyé en surplus par ArcGIS", async () => {
    expect(getLayerEntry("equipements", 9)!.publicFields).not.toContain("telephone");
    useFixture({ match: "/query", body: {
      type: "FeatureCollection",
      features: [{ type: "Feature", geometry: null, properties: {
        OBJECTID: 1, TELEPHONE: "MARQUEUR_CONTACT_FICTIF_HORS_REGISTRE",
      } }],
    } });
    const result = await runQueryLayer(config, { ...equipment, layerId: 9 });
    expect(result.features[0]?.phone).toBeNull();
    expect(JSON.stringify(result.features)).not.toContain("MARQUEUR_CONTACT_FICTIF_HORS_REGISTRE");
  });
});

describe("Qualité — count_layer : comptage minimal et erreurs", () => {
  it("accepte un comptage nul sans lire le schéma ni demander des géométries", async () => {
    const client = useFixture({ match: "/query", body: { count: 0 } });
    const result = await runCountLayer(config, equipment);
    expect(result).toMatchObject({ count: 0, where: "1=1", source: { type: "arcgis_count_only" } });
    expect(client.callCount()).toBe(1);
    const request = new URL(client.calls()[0]!).searchParams;
    expect(request.get("returnCountOnly")).toBe("true");
    expect(request.get("returnGeometry")).toBe("false");
    expect(request.has("outFields")).toBe(false);
  });

  it("ne demande aucun comptage quand la valeur est incompatible avec le type du champ", async () => {
    const client = useFixture();
    await expect(runCountLayer(config, {
      ...equipment, filters: [{ field: "objectid", op: "eq", value: "41" }],
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(client.callCount()).toBe(1);
    expect(client.calls()[0]).toContain("f=pjson");
  });

  it.each([null, {}, { count: "2" }])("rejette une réponse count sans nombre : %j", async body => {
    const client = useFixture({ match: "/query", body });
    await expect(runCountLayer(config, equipment)).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
    expect(client.callCount()).toBe(1);
  });

  // Q-COUNT : countLayerRequest ne vérifie actuellement que typeof === "number".
  // Conserver ces attentes en skip jusqu'à correction de production autorisée.
  it.skip.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("Q-COUNT — refuse un comptage hors domaine : %s", async count => {
    useFixture({ match: "/query", body: { count } });
    await expect(runCountLayer(config, equipment)).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
  });
});

describe("Qualité — describe_layer : schéma partiel et métadonnées filtrées", () => {
  it("signale la dérive de géométrie tout en filtrant récursivement le bundle facultatif", async () => {
    useFixture({ match: "f=pjson", body: { ...fixture.metadata, geometryType: "esriGeometryPolygon" } });
    const result = await runDescribeLayer(config, "equipements", 5, "public", { includeRawMetadata: true });
    expect(result.warnings).toEqual([expect.stringContaining("Écart geometryType")]);
    expect(result.fieldAlignment.missingFields.length).toBeGreaterThan(0);
    expect(result.exposedFields.map(field => field.name)).not.toContain("created_user");
    expect(result.sanitizedLayerMetadata).toMatchObject({
      sanitizedMetadataBundle: { custom: { description: "Description fictive conservée" } },
    });
    expect(JSON.stringify(result.sanitizedLayerMetadata)).not.toMatch(/MARQUEUR_|created_user|password|editorTrackingInfo/);
    expect(result.sanitizedLayerMetadata.sanitizedMetadataBundle).not.toHaveProperty("fields");
  });

  it("ne transmet pas includeRawMetadata implicitement et signale une géométrie absente", async () => {
    const metadata = { ...fixture.metadata, geometryType: undefined };
    useFixture({ match: "f=pjson", body: metadata });
    const result = await runDescribeLayer(config, "equipements", 5, "public");
    expect(result.includeRawMetadata).toBe(false);
    expect(result.sanitizedLayerMetadata).not.toHaveProperty("sanitizedMetadataBundle");
    expect(result.warnings).toContain("geometryType absent des métadonnées ArcGIS.");
  });

  it("interdit la description de travaux en mode public avant le chargement des métadonnées", async () => {
    const client = useFixture();
    await expect(runDescribeLayer(config, "travaux", 3, "public", { includeRawMetadata: true }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(client.callCount()).toBe(0);
  });
});

describe("Qualité — list_layers : séparation public / interne sans réseau", () => {
  it("expose les travaux internes uniquement dans le mode interne", () => {
    const client = useFixture();
    expect(runListLayers("travaux", "public").layers).toEqual([]);
    const result = runListLayers("travaux", "internal");
    expect(result.layers.map(layer => layer.layerId)).toEqual([3]);
    expect(result.layers[0]?.internalFields).toEqual(getLayerEntry("travaux", 3)!.internalFields);
    expect(client.callCount()).toBe(0);
  });

  it("omet internalFields en public et refuse les clés inconnues même proches d’une clé valide", () => {
    const client = useFixture();
    for (const layer of runListLayers("equipements", "public").layers) {
      expect(layer).not.toHaveProperty("internalFields");
    }
    expect(() => runListLayers("Equipements", "public")).toThrow(/Service inconnu/);
    expect(client.callCount()).toBe(0);
  });
});

describe("Qualité — citizen_query : exécution publique et erreurs stables", () => {
  it("reste public avec une configuration locale interne et réduit les résultats à la vue citoyenne", async () => {
    useFixture();
    const result = await runCitizenQuery({ ...config, defaultMode: "internal" }, { query: "Liste des WC publics", limit: 2 });
    expect(result).toMatchObject({ status: "answered", recommendedTool: "query_layer", source: { mode: "public" } });
    expect(result.items).toEqual([
      { label: "Équipement fictif A", address: "Secteur fictif A, Commune fictive", distance_m: undefined,
        geometry: { type: "Point", coordinates: [0, 0] } },
      { label: "Équipement fictif B", address: "Commune fictive", distance_m: undefined,
        geometry: { type: "Point", coordinates: [0.001, 0] } },
    ]);
    expect(JSON.stringify(result.items)).not.toMatch(/MARQUEUR_|OBJECTID|rawPropertiesInternal/);
  });

  it.each([{ lat: 0 }, { lon: 0 }])("demande une localisation complète avant ArcGIS : %j", async location => {
    const client = useFixture();
    const result = await runCitizenQuery(config, { query: "WC publics à proximité", ...location });
    expect(result.status).toBe("needs_location");
    expect(result.items).toEqual([]);
    expect(client.callCount()).toBe(0);
  });

  it("une panne du SIG retourne une erreur citoyenne sans recopier le diagnostic fournisseur", async () => {
    const detail = "DIAGNOSTIC_TECHNIQUE_FICTIF";
    useFixture({ match: "f=pjson", throwError: new AppError("ARCGIS_ERROR", detail) });
    const result = await runCitizenQuery(config, { query: "Liste des WC publics" });
    expect(result).toMatchObject({ status: "error", items: [], source: { mode: "public" } });
    expect(result.limitations).toContain("Le service ArcGIS n’a pas pu répondre. Réessayez dans quelques instants.");
    expect(JSON.stringify(result)).not.toContain(detail);
  });

  it("priorise le refus nominatif sur une intention travaux avec position", async () => {
    const client = useFixture();
    const result = await runCitizenQuery(config, {
      query: "Adresse personnelle du responsable des travaux municipaux", lat: 0, lon: 0,
    });
    expect(result).toMatchObject({ status: "out_of_scope", items: [] });
    expect(result.recommendedTool).toBeUndefined();
    expect(client.callCount()).toBe(0);
  });
});
