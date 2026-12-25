/**
 * Relecture contradictoire de la V1.3.3 : cas qui échouaient encore sur 43ee0ee.
 * Réponses du portail simulées, lieux et dates fictifs. Aucun appel réseau.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearArcgisHttpCache, networkArcgisHttpClient, setArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { queryLayerRequest } from "../src/arcgis/client.js";
import { loadConfig } from "../src/config.js";
import { runCitizenQuery } from "../src/tools/citizenQuery.js";
import { runGenerateInternalDashboardBrief } from "../src/tools/generateInternalDashboardBrief.js";
import { runListPublicWorks } from "../src/tools/publicWorks.js";
import { runSearchNearby } from "../src/tools/queryLayer.js";
import { runListCurrentWorks, runListLateWorks } from "../src/tools/works.js";
import { parseIsoDayOrToday } from "../src/utils/dates.js";
import { createMockArcgisClient, metaMatcher, type FixtureMatcher } from "./helpers/mockArcgisClient.js";

const cfg = loadConfig();
const LAT = 45.9;
const LON = 6.12;
const CUT = /incompl|limite|partiel/i;

function useMock(...matchers: FixtureMatcher[]) {
  const client = createMockArcgisClient(matchers);
  setArcgisHttpClient(client);
  return client;
}
const hasPoint = (url: string) => new URL(url).searchParams.has("geometry");
const feature = (id: number, geometry: unknown) => ({
  type: "Feature",
  geometry,
  properties: { objectid: id, titre: `Élément fictif ${id}`, nom: `Élément fictif ${id}`, adresse: "Rue Fictive" },
});
const collection = (features: unknown[]) => ({ type: "FeatureCollection", features });
const layerMeta = { id: 1, fields: ["objectid", "titre", "nom", "adresse"].map(name => ({ name, type: "esriFieldTypeString" })) };
const isMeta = (url: string) => !url.includes("/query");
/** Tracé de 3 km dont le bord passe à moins de 100 m du point demandé. */
const longPath = [[LON + 0.001, LAT], [LON + 0.02, LAT], [LON + 0.04, LAT]];
const farPoint = { type: "Point", coordinates: [6.3, LAT] };

beforeEach(() => clearArcgisHttpCache());
afterEach(() => {
  setArcgisHttpClient(null);
  clearArcgisHttpCache();
  vi.unstubAllGlobals();
});

describe("réponses vides près d'un point", () => {
  const ask = (query: string) => runCitizenQuery(cfg, { query, lat: LAT, lon: LON, radiusMeters: 500 });
  const PARKING = "Où est le parking relais le plus proche ?";
  const WORKS = "Y a-t-il des travaux près de moi ?";

  it.each([
    ["ligne GeoJSON", { type: "LineString", coordinates: longPath }],
    ["multiligne GeoJSON", { type: "MultiLineString", coordinates: [longPath] }],
    ["surface GeoJSON", { type: "Polygon", coordinates: [[...longPath, [LON + 0.04, LAT + 0.001], longPath[0]]] }],
  ])("un équipement étendu, à moins de 100 m, est trouvé : %s", async (_label, geometry) => {
    useMock({ match: isMeta, body: layerMeta }, { match: "/query", body: collection([feature(1, geometry)]) });
    const r = await ask(PARKING);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]!.distance_m).toBeLessThan(100);
  });

  it("équipement étendu trouvé aussi en Esri JSON", async () => {
    useMock(
      { match: isMeta, body: layerMeta },
      { match: "f=geojson", body: { error: { code: 400 } } },
      { match: "/query", body: { features: [{ attributes: { objectid: 1 }, geometry: { paths: [longPath] } }] } },
    );
    expect((await ask(PARKING)).items).toHaveLength(1);
  });

  it("équipements : un repli spatial saturé ne permet pas d'affirmer une absence", async () => {
    useMock(
      { match: isMeta, body: layerMeta },
      { match: hasPoint, body: { error: { code: 400 } } },
      { match: "/query", body: collection(Array.from({ length: 500 }, (_, i) => feature(i, farPoint))) },
    );
    const r = await ask(PARKING);
    expect(r.items).toEqual([]);
    expect(r.citizenAnswer).not.toContain("Aucun résultat à proximité");
    expect(r.citizenAnswer).toMatch(CUT);
  });

  it.each([["travaux", WORKS, "Aucun chantier"], ["équipements", PARKING, "Aucun résultat à proximité"]])(
    "%s : un élément reçu sans position exploitable n'est pas une absence", async (_label, query, absence) => {
      useMock({ match: isMeta, body: layerMeta }, { match: "/query", body: collection([feature(1, null)]) });
      const r = await ask(query);
      expect(r.items).toEqual([]);
      expect(r.citizenAnswer).not.toContain(absence);
      expect(r.citizenAnswer).toMatch(CUT);
    },
  );
});

describe("listes coupées", () => {
  const cutPortal = (): FixtureMatcher[] => [
    { match: metaMatcher("TRAVAUX/MapServer", 3), fixture: "travaux-metadata" },
    { match: "f=geojson", body: { error: { code: 400 } } },
    { match: "/query", body: { exceededTransferLimit: true, features: [{ attributes: { objectid: 1 }, geometry: null }] } },
  ];

  it.each([["list_current_works", runListCurrentWorks], ["list_late_works", runListLateWorks]])(
    "%s signale la coupure annoncée par le portail", async (_label, run) => {
      useMock(...cutPortal());
      expect((await run(cfg, { limit: 5 })).warnings.join(" ")).toMatch(CUT);
    },
  );

  it.each([["list_current_works", runListCurrentWorks], ["list_late_works", runListLateWorks]])(
    "%s signale une liste qui atteint la limite, et ne la dépasse pas", async (_label, run) => {
      useMock(cutPortal()[0]!, { match: "/query", body: collection([1, 2, 3].map(id => feature(id, farPoint))) });
      const r = await run(cfg, { limit: 2 });
      expect(r.travaux).toHaveLength(2);
      expect(r.warnings.join(" ")).toMatch(CUT);
    },
  );

  it("le brief interne ne présente pas un total coupé comme complet", async () => {
    useMock(...cutPortal());
    const { structured } = await runGenerateInternalDashboardBrief(cfg, { mode: "internal", format: "json" });
    expect(structured.qualityAlerts.join(" ")).toMatch(CUT);
  });

  it("search_nearby signale que des résultats ont été coupés", async () => {
    useMock({ match: isMeta, body: layerMeta }, {
      match: "/query",
      body: collection([1, 2, 3].map(id => feature(id, { type: "Point", coordinates: [LON, LAT] }))),
    });
    const r = await runSearchNearby(cfg, {
      serviceKey: "mobilite", layerId: 16, lat: LAT, lon: LON, radiusMeters: 500, limit: 2, mode: "public",
    });
    expect(r.countReturned).toBe(2);
    expect(r.warnings.join(" ")).toMatch(CUT);
  });
});

describe("dates écrites par l'appelant", () => {
  it.each(["2026-07-02T23:30:00", "2026-07-02 23:30", "2026-07-02T23:30:00+02:00", "2026-07-02T21:30:00Z"])(
    "« %s » reste le 2 juillet à Annecy", raw => expect(parseIsoDayOrToday(raw)).toBe("2026-07-02"));

  it.each(["02/07/2026", "31/02/2026", "2 juillet 2026", "1", "Feb 31 2026", "2026-07-02 demain"])(
    "« %s » n'est pas une date ISO : refus, pas une autre date", raw => {
      expect(() => parseIsoDayOrToday(raw)).toThrow(/Date invalide/);
    });
});

it("une réponse 200 sans données exploitables n'est pas gardée en cache", async () => {
  const healthy = collection([feature(1, null)]);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json(healthy))
    .mockResolvedValueOnce(Response.json({ status: "error", messages: ["indisponible"] }))
    .mockResolvedValueOnce(Response.json({ status: "error", messages: ["indisponible"] })));
  setArcgisHttpClient(networkArcgisHttpClient);
  const params = {
    serviceKey: "travaux", layerId: 3, servicePath: "FLUX_SITE_INTERNET/TRAVAUX/MapServer",
    where: "1=1", outFields: "objectid", returnGeometry: false, outSR: 4326, limit: 2,
  };
  await expect(queryLayerRequest(params, cfg)).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
  await expect(queryLayerRequest(params, cfg)).resolves.toMatchObject({ features: [{}] });
});

it.each([
  ["travaux près d'un point", "Y a-t-il des travaux près de moi ?", true],
  ["travaux sans lieu", "Quels travaux à Annecy ?", false],
  ["équipement près d'un point", "Où est le parking le plus proche ?", true],
  ["équipement sans lieu", "Où sont les toilettes publiques ?", false],
])("réponse vide, %s : l'absence n'est pas présentée comme certaine", async (_label, query, near) => {
  useMock({ match: isMeta, body: layerMeta }, { match: "/query", body: collection([]) });
  const r = await runCitizenQuery(cfg, { query, ...(near && { lat: LAT, lon: LON }) });
  expect(r).toMatchObject({ status: "answered", items: [] });
  expect(r.citizenAnswer).toContain("Cela ne prouve pas qu'il n'y en a pas");
});

it("réponse vide près d'un point : le rayon et la couche cherchés sont annoncés", async () => {
  // Questions 26 et 42 du jeu de 60 : l'élément existe, mais plus loin ou dans une autre couche.
  const ask = (query: string) => runCitizenQuery(cfg, { query, lat: LAT, lon: LON });
  useMock({ match: isMeta, body: layerMeta }, { match: "/query", body: collection([feature(1, farPoint)]) });
  expect((await ask("École proche du 5 impasse")).citizenAnswer).toContain("rayon de 1000 m");
  expect((await ask("Des travaux près d'ici ?")).citizenAnswer).toContain("rayon de 1000 m");
  const parking = (await ask("Un parking dans le coin, vite !")).citizenAnswer;
  expect(parking).toContain("« Parking relais »");
  expect(parking).toContain("seules ces données ont été consultées");
});

it("une liste coupée et vide ne dit pas « Aucun chantier »", async () => {
  useMock(
    { match: "f=geojson", body: { error: { code: 400 } } },
    { match: "/query", body: { exceededTransferLimit: true, features: [] } },
  );
  expect((await runListPublicWorks(cfg, {})).warnings.join(" ")).toMatch(CUT);
  expect((await runCitizenQuery(cfg, { query: "Quels travaux à Annecy ?" })).citizenAnswer).not.toContain("Aucun chantier");
});

it("question très longue et répétitive : analyse en temps borné", async () => {
  useMock({ match: "/query", body: collection([]) });
  for (const unit of ["la rue ferme ", "ce que la l'", "location de la ", "   "]) {
    const start = performance.now();
    await runCitizenQuery(cfg, { query: `la rue ${unit.repeat(200)};` }).catch(() => undefined);
    expect(performance.now() - start).toBeLessThan(500);
  }
});
