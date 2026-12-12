import { afterEach, expect, it } from "vitest";
import { setArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { runListPublicWorks, runSearchPublicWorksNearby } from "../src/tools/publicWorks.js";
import { AppError } from "../src/utils/errors.js";
import { createMockArcgisClient, type FixtureMatcher } from "./helpers/mockArcgisClient.js";

const config = loadConfig();
const date = "2026-02-02";

function useMock(...fixtures: FixtureMatcher[]) {
  const client = createMockArcgisClient(fixtures);
  setArcgisHttpClient(client);
  return client;
}

afterEach(() => setArcgisHttpClient(null));

it.each([
  ["upcoming", "ac_date_debut > date '2026-02-02'"],
  ["late", "controle_resultat = 'En cours hors délai'"],
] as const)("adresse à ArcGIS le filtre %s et normalise la date civile", async (status, predicate) => {
  const client = useMock({ match: "/query", body: { type: "FeatureCollection", features: [] } });
  const result = await runListPublicWorks(config, { date: `${date}T12:00:00Z`, status, commune: " Secteur d'essai " });
  expect(result).toMatchObject({ date, count: 0 });
  expect(new URL(client.calls()[0]!).searchParams.get("where")).toBe(`(${predicate}) AND commune_deleguee = 'Secteur d''essai'`);
});

it.each([{ date: "illisible" }, { limit: 0 }, { commune: "s".repeat(81) }])(
  "rejette les paramètres hors contrat avant ArcGIS (%j)", async parameters => {
    const client = useMock();
    await expect(runListPublicWorks(config, parameters)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(client.callCount()).toBe(0);
  },
);

it.each([
  new AppError("ARCGIS_ERROR", "Timeout ArcGIS"),
  new AppError("ARCGIS_ERROR", "Quota atteint", { details: { status: 429 } }),
  new AppError("ARCGIS_ERROR", "ArcGIS HTTP 500", { details: { status: 500 } }),
  new AppError("ARCGIS_ERROR", "Service indisponible", { details: { status: 503 } }),
  new AppError("ARCGIS_ERROR", "Réponse trop volumineuse", { details: { maxBytes: 1024 } }),
])("ne relance pas une recherche de travaux plus large après $message", async error => {
  const client = useMock({ match: "/query", throwError: error });
  await expect(runSearchPublicWorksNearby(config, { latitude: 0, longitude: 0, date })).rejects.toBe(error);
  expect(client.callCount()).toBe(1);
});

it.each(["Invalid geometry.", "The geometry is invalid.", "Géométrie non valide."])(
  "effectue un seul repli pour les travaux après le rejet ArcGIS 500 « %s »", async message => {
    const client = useMock(
      { match: url => new URL(url).searchParams.has("geometry"), body: { error: { code: 500, message } } },
      { match: "/query", body: { type: "FeatureCollection", features: [] } },
    );
    const result = await runSearchPublicWorksNearby(config, { latitude: 0, longitude: 0, date });
    expect(result.warnings.join(" ")).toContain("fallback sur requête large");
    const queries = client.calls().map(url => new URL(url).searchParams);
    expect(queries.map(q => [q.get("f"), q.has("geometry")])).toEqual([["geojson", true], ["geojson", false]]);
  },
);

it("respecte une annulation entre le rejet du filtre et la requête large", async () => {
  const controller = new AbortController();
  const reason = new Error("Budget expiré");
  const client = useMock({
    match: url => {
      if (new URL(url).searchParams.get("f") === "json") controller.abort(reason);
      return true;
    },
    body: { error: { code: 400 } },
  });
  await expect(runSearchPublicWorksNearby(
    { ...config, requestSignal: controller.signal }, { latitude: 0, longitude: 0, date },
  )).rejects.toBe(reason);
  expect(client.calls().map(url => new URL(url).searchParams.has("geometry"))).toEqual([true, true]);
});

it.each([400, 422])("après le rejet %i, effectue le repli spatial et écarte les chemins Esri hors rayon", async code => {
  const path = { paths: [[[0, 0], [0.001, 0], [0.002, 0]]] };
  const features = [
    { attributes: { OBJECTID: 1, TITRE: "Chantier de test", ADRESSE: "Secteur fictif" }, geometry: path },
    { attributes: { OBJECTID: 2, TITRE: "Sans géométrie" }, geometry: { rings: [] } },
    { attributes: { OBJECTID: 3, TITRE: "Hors rayon" }, geometry: { x: 0.04, y: 0 } },
  ];
  const client = useMock(
    { match: url => new URL(url).searchParams.has("geometry"), body: { error: { code } } },
    { match: "f=geojson", body: { error: { code: 400 } } },
    { match: "f=json", body: { features } },
  );
  const result = await runSearchPublicWorksNearby(config, { latitude: 0, longitude: 0, date, radiusMeters: 300, includeGeometry: true });
  expect(result).toMatchObject({ count: 1, items: [{ titre_public: "Chantier de test", distance_m: expect.any(Number), geometry: path }] });
  expect(result.warnings.join(" ")).toContain("fallback sur requête large");
  expect(result.warnings.join(" ")).toContain("1 entité(s) ignorée(s)");
  expect(client.callCount()).toBe(4);
});

it("signale une géométrie vide et les attributs métier incomplets dans la liste publique", async () => {
  useMock({ match: "f=geojson", body: { error: { code: 400 } } }, { match: "f=json", body: { features: [{
    attributes: { OBJECTID: 5, COMMUNE_DELEGUEE: " ", CONTROLE_RESULTAT: " ", AC_DATE_DEBUT: Date.UTC(2026, 0, 3), AC_DATE_FIN: Date.UTC(2026, 0, 2) },
    geometry: { paths: [] },
  }] } });
  const result = await runListPublicWorks(config, { date, includeGeometry: true });
  expect(result.items[0]).toMatchObject({ titre_public: "Travaux sur voirie", statut_public: "Statut non renseigné", commune_deleguee: null,
    qualityFlags: { missingGeometry: true, missingAddress: true, missingTitle: true, dateIncoherence: true } });
  expect(result.items[0]).not.toHaveProperty("geometry");
  expect(result.warnings.join(" ")).toContain("Esri JSON");
  expect(result.warnings.join(" ")).toContain("sans géométrie utile");
});
