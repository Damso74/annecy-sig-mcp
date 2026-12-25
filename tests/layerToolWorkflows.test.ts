import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { getLayerEntry } from "../src/registry.js";
import { runDetectDataQualityIssues } from "../src/tools/quality.js";
import { runQueryLayer, runSearchNearby } from "../src/tools/queryLayer.js";
import { createMockArcgisClient, type FixtureMatcher } from "./helpers/mockArcgisClient.js";

const config = loadConfig();
const equipment = { serviceKey: "equipements", layerId: 5, mode: "public" } as const;
const work = { serviceKey: "travaux", layerId: 3, mode: "internal" } as const;
const mobility = { serviceKey: "mobilite", layerId: 10, mode: "public" } as const;
const point = (lon: number) => ({ type: "Point", coordinates: [lon, 0] });
const feature = (properties: Record<string, unknown>, geometry: unknown = point(0)) => ({
  type: "Feature", properties, geometry,
});
const collection = (...features: ReturnType<typeof feature>[]) => ({ type: "FeatureCollection", features });
const fields = (...names: string[]) => ({ objectIdField: "OBJECTID", fields: names.map(name => ({ name })) });

function useMock(...matchers: FixtureMatcher[]) {
  const client = createMockArcgisClient(matchers);
  setArcgisHttpClient(client);
  return client;
}

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => {
  setArcgisHttpClient(null);
  vi.restoreAllMocks();
});

describe("Diagnostics de qualité", () => {
  it("agrège doublons, champs vides, dates et statuts d’un échantillon de travaux", async () => {
    const client = useMock({ match: "/query", body: collection(
      feature({ OBJECTID: 1, AC_NUM: "", TITRE: "", CONTROLE_RESULTAT: "provisoire", AC_DATE_DEBUT: "illisible", DESCRIPTION: "PERMANEENT" }, null),
      feature({ OBJECTID: 2, AC_NUM: "A-1", TITRE: "Travaux fictifs", ADRESSE: "Secteur fictif", CONTROLE_RESULTAT: "En cours", AC_DATE_DEBUT: Date.UTC(2026, 0, 3), AC_DATE_FIN: Date.UTC(2026, 0, 2) }),
      feature({ OBJECTID: 3, AC_NUM: " a-1 ", TITRE: " ", ADRESSE: " " }, { type: "Point", coordinates: [] }),
    ) });
    const result = await runDetectDataQualityIssues(config, { ...work, sampleLimit: 3 });
    expect(result).toMatchObject({
      totalSampled: 3, missingGeometryCount: 2, missingAddressCount: 2, missingTitleCount: 2,
      duplicateCandidateCount: 1, unknownStatusCount: 1, suspiciousDateCount: 2,
      suspiciousValues: ["ac_num vide", "Orthographe suspecte PERMANEENT"],
    });
    expect(result.nullRateByField.ac_date_fin).toBe(2 / 3);
    expect(result.recommendations).toEqual(expect.arrayContaining([
      expect.stringContaining("ac_date_fin"), expect.stringContaining("Géométrie manquante"),
      expect.stringContaining("Statuts travaux"),
    ]));
    expect(result.recommendations.join(" ")).not.toContain('"description"');
    expect(result.qualityFlagsSample[1]).toMatchObject({ invalidDateOrder: true });
    expect(new URL(client.calls()[0]!).searchParams.get("resultRecordCount")).toBe("3");
  });

  it("rend un diagnostic vide explicite pour une couche publique sans entités", async () => {
    useMock({ match: "/query", body: collection() });
    await expect(runDetectDataQualityIssues(config, equipment)).resolves.toMatchObject({
      totalSampled: 0, nullRateByField: {}, missingGeometryCount: 0, missingAddressCount: null,
      missingTitleCount: null, unknownStatusCount: null, duplicateCandidateCount: 0, recommendations: [],
    });
  });
});

describe("Requêtes de couche", () => {
  it("réserve le titre interne d’une administration au mode internal même si ArcGIS le renvoie en public", async () => {
    const admin = { serviceKey: "equipements", layerId: 0 };
    useMock(
      { match: "f=pjson", body: fields("OBJECTID", "TITRE", "ADRESSE") },
      { match: "/query", body: collection(feature({ OBJECTID: 7, TITRE: "Titre interne fictif", ADRESSE: "Rue fictive" })) },
    );
    const publicResult = await runQueryLayer(config, { ...admin, mode: "public" });
    expect(publicResult.features[0]).toMatchObject({ name: "Administration #7", address: "Rue fictive" });
    expect(JSON.stringify(publicResult)).not.toContain("Titre interne fictif");

    const internal = await runQueryLayer(config, { ...admin, mode: "internal" });
    expect(internal.features[0]).toMatchObject({ name: "Titre interne fictif", rawPropertiesInternal: { titre: "Titre interne fictif" } });
  });

  it("conserve pagination et avertissements lors du repli GeoJSON vers Esri JSON", async () => {
    const client = useMock(
      { match: "f=pjson", body: fields("OBJECTID") },
      { match: "f=geojson", body: { error: { code: 400 } } },
      { match: "f=json", body: { exceededTransferLimit: true, features: [{ attributes: { OBJECTID: 5 }, geometry: null }] } },
    );
    const result = await runQueryLayer(config, { ...equipment, offset: 3, limit: 1, returnGeometry: false });
    expect(result).toMatchObject({ countReturned: 1, limit: 1, offset: 3, source: { formatUsed: "json" } });
    expect(result.features[0]).toMatchObject({ id: 5, name: expect.stringContaining("#5"), geometry: null });
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("Champs du registre absents"), expect.stringContaining("limite de transfert"),
      expect.stringContaining("GeoJSON"),
    ]));
    // Géométrie non demandée (returnGeometry: false) : son absence n'est pas un défaut de la donnée.
    expect(result.warnings.join(" ")).not.toContain("géométrie utile");
    const search = new URL(client.calls().at(-1)!).searchParams;
    expect([search.get("outFields"), search.get("resultOffset"), search.get("returnGeometry")]).toEqual(["OBJECTID", "3", "false"]);
  });

  it("ne conserve que les champs du registre dans la vue brute locale d’un équipement", async () => {
    const field = getLayerEntry(equipment.serviceKey, equipment.layerId)!.publicFields[0]!;
    useMock({ match: "f=pjson", body: fields(field) }, {
      match: "f=geojson", body: collection(feature({ [field]: 12, autre_colonne: "donnée fictive hors registre" })),
    });
    const { features } = await runQueryLayer(config, { ...equipment, mode: "internal", outFields: [field.toUpperCase()] });
    expect(features[0]?.rawPropertiesInternal).toEqual({ [field.toLowerCase()]: 12 });
  });

  it("projette l’arrêté et son lien fictif uniquement dans la requête travaux interne", async () => {
    useMock({ match: "f=pjson", body: fields("OBJECTID", "AC_NUM", "URL_PJ") }, {
      match: "f=geojson", body: collection(feature({ OBJECTID: 1, AC_NUM: "A-1", Titre: "Travaux fictifs",
        URL_PJ: "https://example.test/notice.pdf", AC_DATE_DEBUT: "illisible" })),
    });
    const { features } = await runQueryLayer(config, work);
    expect(features[0]).toMatchObject({ id: 1, numero_arrete: "A-1", titre: "Travaux fictifs",
      url_piece_jointe: "https://example.test/notice.pdf", date_debut_iso: null,
      dateWarnings: [expect.stringContaining("non numérique")] });
  });
});

describe("Recherche spatiale", () => {
  it.each([
    { code: 403 }, { code: 429 }, { code: 499 }, { code: 500 }, { code: 503 },
    { code: 500, message: "Invalid token while querying geometry." },
  ])("propage l’erreur ArcGIS %j sans élargir la recherche", async error => {
    const client = useMock(
      { match: "f=pjson", body: fields("OBJECTID") },
      { match: "/query", body: { error } },
    );
    await expect(runSearchNearby(config, { ...mobility, lat: 0, lon: 0, radiusMeters: 500 }))
      .rejects.toMatchObject({ code: "ARCGIS_ERROR", details: { code: error.code } });
    expect(client.calls().filter(url => url.includes("/query"))).toHaveLength(1);
  });

  it("se replie une seule fois si le corps ArcGIS signale une géométrie invalide avec le code 500", async () => {
    const error = { code: 500, message: "Failed to execute query.", details: ["Invalid query geometry."] };
    const client = useMock(
      { match: "f=pjson", body: fields("OBJECTID") },
      { match: url => new URL(url).searchParams.has("geometry"), body: { error } },
      { match: "/query", body: collection(feature({ OBJECTID: 1 }), feature({ OBJECTID: 2 }, point(0.03))) },
    );
    const result = await runSearchNearby(config, { ...mobility, lat: 0, lon: 0, radiusMeters: 500 });
    expect(result).toMatchObject({ spatialServerFilterUsed: false, poolScanned: 2, features: [{ id: 1 }] });
    expect(result.fallbackReason).toBe("Erreur signalée par ArcGIS.");
    const queries = client.calls().filter(url => url.includes("/query")).map(url => new URL(url).searchParams);
    expect(queries.map(q => [q.get("f"), q.has("geometry")])).toEqual([["geojson", true], ["geojson", false]]);
  });

  it.each([true, false])("filtre et trie le voisinage avec ArcGIS disponible=%s", async available => {
    const sample = collection(
      feature({ OBJECTID: 1 }, point(0.003)), feature({ OBJECTID: 2, NOM: "Hors registre", TITRE: "Station fictive" }, point(0.001)),
      feature({ OBJECTID: 3 }, point(0.03)), feature({ OBJECTID: 4 }, null),
    );
    const client = useMock({ match: "f=pjson", body: fields("OBJECTID", "TITRE") },
      { match: url => new URL(url).searchParams.has("geometry"), body: available ? sample : { error: { code: 400 } } },
      { match: "/query", body: sample },
    );
    const result = await runSearchNearby(config, { ...mobility, lat: 0, lon: 0, radiusMeters: 500, limit: 1 });
    expect(result).toMatchObject({ countReturned: 1, poolScanned: 4, spatialServerFilterUsed: available });
    expect(result.features[0]).toMatchObject({ id: 2, name: "Station fictive", distanceMeters: expect.any(Number) });
    expect(result.warnings.join(" ")).toContain("géométrie non exploitable");
    expect(new URL(client.calls()[1]!).searchParams.get("distance")).toBe("500");
    expect(new URL(client.calls().at(-1)!).searchParams.has("geometry")).toBe(available);
    if (!available) expect(result.warnings.join(" ")).toContain("filtre Haversine côté MCP");
  });
});
