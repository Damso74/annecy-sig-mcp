/**
 * Audit de fiabilité — preuves seulement, aucune correction.
 *
 * Les tests « DÉFAUT » échouent volontairement sur main (52172f6) : chacun décrit
 * le comportement attendu. Les tests « témoin » réussissent et vérifient que
 * la simulation elle-même est correcte. Aucun appel réseau.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearArcgisHttpCache,
  networkArcgisHttpClient,
  setArcgisHttpClient,
} from "../src/arcgis/httpClient.js";
import { getLayerMetadata, queryLayerRequest } from "../src/arcgis/client.js";
import { loadConfig } from "../src/config.js";
import { runCitizenQuery } from "../src/tools/citizenQuery.js";
import { runListPublicWorks, runSearchPublicWorksNearby } from "../src/tools/publicWorks.js";
import { runQueryLayer } from "../src/tools/queryLayer.js";
import { runListCurrentWorks } from "../src/tools/works.js";
import { createMockArcgisClient, metaMatcher, type FixtureMatcher } from "./helpers/mockArcgisClient.js";

const cfg = loadConfig();
const day = "2026-07-02";
const here = { latitude: 45.9, longitude: 6.12 };
const TRAVAUX = "FLUX_SITE_INTERNET/TRAVAUX/MapServer";

function useMock(...matchers: FixtureMatcher[]) {
  const client = createMockArcgisClient(matchers);
  setArcgisHttpClient(client);
  return client;
}

const params = (url: string) => new URL(url).searchParams;
const work = (id: number, geometry: unknown, extra: Record<string, unknown> = {}) => ({
  type: "Feature",
  properties: {
    objectid: id,
    titre: `Chantier fictif ${id}`,
    adresse: "Secteur fictif",
    controle_resultat: "En cours",
    ac_date_debut: Date.UTC(2026, 5, 1),
    ac_date_fin: Date.UTC(2026, 7, 1),
    ...extra,
  },
  geometry,
});
const collection = (features: unknown[], extra: Record<string, unknown> = {}) => ({
  type: "FeatureCollection",
  features,
  ...extra,
});
const point = (lon: number, lat: number) => ({ type: "Point", coordinates: [lon, lat] });
const box = (west: number, south: number, east: number, north: number) => ({
  type: "Polygon",
  coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]],
});

beforeEach(() => clearArcgisHttpCache());
afterEach(() => {
  setArcgisHttpClient(null);
  clearArcgisHttpCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("F1 — panne passagère conservée en cache (src/arcgis/httpClient.ts)", () => {
  const base = `${cfg.annecySigBaseUrl}/${TRAVAUX}/3`;

  /** Le portail répond d'abord `first`, puis fonctionne de nouveau. */
  function portalRecoversAfter(first: Response, healthy: unknown) {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(first)
      .mockImplementation(async () => Response.json(healthy));
    vi.stubGlobal("fetch", fetchMock);
    setArcgisHttpClient(networkArcgisHttpClient);
    return fetchMock;
  }
  const readMetadata = () => getLayerMetadata("travaux", cfg, TRAVAUX, 3);

  it("témoin : après une panne HTTP 503, l'appel suivant retrouve le service", async () => {
    portalRecoversAfter(new Response("", { status: 503 }), { id: 3, fields: [] });
    await expect(readMetadata()).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
    await expect(readMetadata()).resolves.toMatchObject({ id: 3 });
  });

  it("DÉFAUT : une erreur ArcGIS en HTTP 200 ne doit pas bloquer les métadonnées 30 minutes", async () => {
    const fetchMock = portalRecoversAfter(
      Response.json({ error: { code: 500, message: "Service not started" } }),
      { id: 3, fields: [] },
    );
    await expect(readMetadata()).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
    await expect(readMetadata()).resolves.toMatchObject({ id: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("DÉFAUT : une erreur ArcGIS en HTTP 200 ne doit pas bloquer les requêtes 5 minutes", async () => {
    portalRecoversAfter(Response.json({ error: { code: 500, message: "Service not started" } }), { count: 7 });
    const url = `${base}/query?f=json&returnCountOnly=true`;
    await networkArcgisHttpClient.getJson(url, cfg);
    await expect(networkArcgisHttpClient.getJson(url, cfg)).resolves.toEqual({ count: 7 });
  });
});

describe("F2 — chantier étendu présenté comme absent (src/tools/publicWorks.ts)", () => {
  // Emprise de 4 km environ. Le point demandé est DANS l'emprise, le centre est à 1,9 km.
  const surrounding = work(1, box(6.119, 45.899, 6.17, 45.901));

  it("témoin : un petit chantier au même endroit est trouvé", async () => {
    useMock({ match: "/query", body: collection([work(1, box(6.1199, 45.8999, 6.1201, 45.9001))]) });
    expect((await runSearchPublicWorksNearby(cfg, { ...here, radiusMeters: 500, date: day })).count).toBe(1);
  });

  it("DÉFAUT : un chantier qui contient le point demandé doit être trouvé", async () => {
    useMock({ match: "/query", body: collection([surrounding]) });
    const result = await runSearchPublicWorksNearby(cfg, { ...here, radiusMeters: 500, date: day });
    expect(result.count).toBe(1);
  });

  it("DÉFAUT : citizen_query ne doit pas répondre « Aucun chantier connu » sur ce chantier", async () => {
    useMock({ match: "/query", body: collection([surrounding]) });
    const result = await runCitizenQuery(cfg, {
      query: "Y a-t-il des travaux près de moi ?", lat: here.latitude, lon: here.longitude, radiusMeters: 500,
    });
    expect(result.citizenAnswer).not.toContain("Aucun chantier connu");
  });
});

describe("F3 — liste coupée sans avertissement", () => {
  const cut = /limite|partiel|tronqu|incompl/i;
  const query = { serviceKey: "travaux", layerId: 3, servicePath: TRAVAUX, where: "1=1", outFields: "*", returnGeometry: true, outSR: 4326, limit: 2 };

  it("témoin : la coupure est vue au format Esri JSON", async () => {
    useMock(
      { match: "f=geojson", body: { error: { code: 400 } } },
      { match: "f=json", body: { exceededTransferLimit: true, features: [] } },
    );
    expect((await queryLayerRequest(query, cfg)).rawExceeded).toBe(true);
  });

  it.each([
    ["à la racine", { exceededTransferLimit: true }],
    ["dans properties", { properties: { exceededTransferLimit: true } }],
  ])("DÉFAUT : la coupure doit être vue en GeoJSON, format demandé en premier (%s)", async (_place, flag) => {
    useMock({ match: "/query", body: collection([work(1, point(6.12, 45.9))], flag) });
    expect((await queryLayerRequest(query, cfg)).rawExceeded).toBe(true);
  });

  it("DÉFAUT : list_public_works doit signaler une liste coupée", async () => {
    // Même en Esri JSON, où le client connaît la coupure, l'outil ne la transmet pas.
    useMock(
      { match: "f=geojson", body: { error: { code: 400 } } },
      { match: "f=json", body: {
        exceededTransferLimit: true,
        features: [1, 2].map(id => ({ attributes: { objectid: id, titre: "Chantier fictif" }, geometry: null })),
      } },
    );
    const result = await runListPublicWorks(cfg, { date: day, limit: 2 });
    expect(result.count).toBe(2);
    expect(result.warnings.join(" ")).toMatch(cut);
  });

  it("DÉFAUT : un repli spatial saturé ne permet pas d'affirmer « Aucun chantier connu »", async () => {
    // Le portail refuse le filtre spatial, puis renvoie autant de lignes que demandé, toutes loin.
    const client = useMock(
      { match: url => params(url).has("geometry"), body: { error: { code: 400 } } },
      { match: "/query", body: collection(
        Array.from({ length: 200 }, (_, i) => work(i + 1, point(6.3, 45.9))), { exceededTransferLimit: true },
      ) },
    );
    const result = await runCitizenQuery(cfg, {
      query: "Y a-t-il des travaux près de moi ?", lat: here.latitude, lon: here.longitude, radiusMeters: 500,
    });
    expect(params(client.calls().at(-1)!).get("resultRecordCount")).toBe("200");
    const text = [result.citizenAnswer, ...result.limitations].join(" ");
    expect(result.status === "error" || cut.test(text), text).toBe(true);
  });
});

describe("F4 — « aujourd'hui » calculé en UTC et non à l'heure d'Annecy", () => {
  // 2 juillet 2026, 00 h 30 à Annecy = 1er juillet, 22 h 30 UTC.
  const justAfterMidnight = new Date("2026-07-02T00:30:00+02:00");

  it("témoin : à midi, la date est la bonne", async () => {
    vi.useFakeTimers({ now: new Date("2026-07-02T12:00:00+02:00"), toFake: ["Date"] });
    useMock({ match: "/query", body: collection([]) });
    expect((await runListPublicWorks(cfg, {})).date).toBe(day);
  });

  it("DÉFAUT : list_public_works doit utiliser le 2 juillet (src/tools/publicWorks.ts)", async () => {
    vi.useFakeTimers({ now: justAfterMidnight, toFake: ["Date"] });
    useMock({ match: "/query", body: collection([]) });
    expect((await runListPublicWorks(cfg, {})).date).toBe(day);
  });

  it("DÉFAUT : list_current_works doit utiliser le 2 juillet (src/tools/works.ts)", async () => {
    vi.useFakeTimers({ now: justAfterMidnight, toFake: ["Date"] });
    useMock(
      { match: metaMatcher("TRAVAUX/MapServer", 3), fixture: "travaux-metadata" },
      { match: "/query", body: collection([]) },
    );
    expect((await runListCurrentWorks(cfg, {})).date).toBe(day);
  });
});

describe("F5 — géométrie non demandée présentée comme manquante", () => {
  /** Comme ArcGIS : géométrie renvoyée seulement si `returnGeometry=true`. */
  const honest = (): FixtureMatcher[] => [
    { match: metaMatcher("TRAVAUX/MapServer", 3), fixture: "travaux-metadata" },
    { match: metaMatcher("EQUIPEMENTS/MapServer", 5), fixture: "equipements-wc-metadata" },
    { match: url => params(url).get("returnGeometry") === "true", body: collection([work(1, point(6.12, 45.9))]) },
    { match: "/query", body: collection([work(1, null)]) },
  ];

  it("témoin : avec includeGeometry=true, aucun drapeau", async () => {
    useMock(...honest());
    const result = await runListPublicWorks(cfg, { date: day, includeGeometry: true });
    expect(result.items[0]!.qualityFlags.missingGeometry).toBeUndefined();
  });

  it("DÉFAUT : list_public_works, réglage par défaut (src/tools/publicWorks.ts)", async () => {
    useMock(...honest());
    const result = await runListPublicWorks(cfg, { date: day });
    expect(result.items[0]!.qualityFlags.missingGeometry).toBeUndefined();
  });

  it("DÉFAUT : list_current_works, statistique withoutGeometry (src/tools/works.ts)", async () => {
    useMock(...honest());
    const result = await runListCurrentWorks(cfg, { date: day, includeGeometry: false });
    expect(result.stats.withoutGeometry).not.toBe(1);
  });

  it("DÉFAUT : query_layer, avertissement (src/tools/queryLayer.ts)", async () => {
    useMock(...honest());
    const result = await runQueryLayer(cfg, { serviceKey: "equipements", layerId: 5, mode: "public", returnGeometry: false });
    expect(result.warnings.join(" ")).not.toContain("sans géométrie utile");
  });
});

describe("F6 — dates (src/tools/publicWorks.ts)", () => {
  it("témoin : une vraie inversion de dates est signalée", async () => {
    useMock({ match: "/query", body: collection([work(1, null, { ac_date_fin: Date.UTC(2026, 4, 1) })]) });
    const result = await runListPublicWorks(cfg, { date: day, status: "all" });
    expect(result.items[0]!.qualityFlags.dateIncoherence).toBe(true);
  });

  it("DÉFAUT : une date de fin vide n'est pas une incohérence de dates", async () => {
    useMock({ match: "/query", body: collection([work(1, null, { ac_date_fin: null })]) });
    const result = await runListPublicWorks(cfg, { date: day, status: "all" });
    expect(result.items[0]!.date_fin_iso).toBeNull();
    expect(result.items[0]!.qualityFlags.dateIncoherence).toBeUndefined();
  });

  it("DÉFAUT : une date impossible doit être refusée avant l'appel au portail", async () => {
    const client = useMock({ match: "/query", body: { error: { code: 400 } } });
    await expect(runListPublicWorks(cfg, { date: "2026-02-31" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(client.callCount()).toBe(0);
  });
});
