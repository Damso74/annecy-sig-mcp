import { afterEach, describe, expect, it, vi } from "vitest";
import { queryLayerRequest } from "../src/arcgis/client.js";
import { assertArcgisUrl, layerQueryUrl } from "../src/arcgis/urls.js";
import { loadConfig } from "../src/config.js";
import { installMockArcgisClient, loadFixture } from "./helpers/mockArcgisClient.js";

const base = "https://portailsig.annecy.fr/server/rest/services";
const path = "FLUX_SITE_INTERNET/EQUIPEMENTS/MapServer";
const cfg = { ...loadConfig(), annecySigBaseUrl: base, allowedHost: "portailsig.annecy.fr" };
const params = {
  serviceKey: "equipements", servicePath: path, layerId: 5,
  where: "1=1", outFields: "OBJECTID", returnGeometry: true, outSR: 4326, limit: 2,
};
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  vi.unstubAllEnvs();
});

describe("Qualité — frontières URL et configuration", () => {
  it("encode les littéraux sans créer de paramètre ArcGIS supplémentaire", () => {
    const where = "DENOMINATION = 'A&B # + % essai'";
    const url = layerQueryUrl(base, path, 5, { where, offset: undefined, returnGeometry: false }, "geojson");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe(`/server/rest/services/${path}/5/query`);
    expect([...parsed.searchParams.entries()]).toEqual([
      ["f", "geojson"], ["where", where], ["returnGeometry", "false"],
    ]);
    expect(() => assertArcgisUrl(base, url, cfg.allowedHost)).not.toThrow();
  });

  it.each([
    "http://portailsig.annecy.fr/server/rest/services/layer",
    "https://portailsig.annecy.fr.example.test/server/rest/services/layer",
    "https://example.test/server/rest/services/layer",
    "https://portailsig.annecy.fr/server/rest/private/layer",
    "https://portailsig.annecy.fr:8443/server/rest/services/layer",
    "https://test@portailsig.annecy.fr/server/rest/services/layer",
  ])("refuse une URL en dehors du périmètre : %s", url => {
    expect(() => assertArcgisUrl(base, url, cfg.allowedHost)).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  });

  it("conserve la politique HTTP publique malgré les options d’environnement permissives", () => {
    vi.stubEnv("REMOTE_PUBLIC_ONLY", "false");
    vi.stubEnv("REMOTE_ALLOW_INTERNAL_TOOLS", "true");
    vi.stubEnv("DEFAULT_MODE", "internal");
    expect(loadConfig()).toMatchObject({
      defaultMode: "internal", remote: { publicOnly: true, allowInternalTools: false },
    });
  });

  it("Q-01 : refuse un chemin dont seul le préfixe textuel ressemble à la base autorisée", () => {
    expect(() => assertArcgisUrl(base, `${base}-hors-perimetre/layer`, cfg.allowedHost))
      .toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  });

  it.each([base, `${base}?f=pjson`, `${base}/`, `${base}/layer?f=pjson`])(
    "Q-01 : accepte la base exacte ou ses descendants avec une base terminée par un slash : %s", url => {
      expect(() => assertArcgisUrl(`${base}/`, url, cfg.allowedHost)).not.toThrow();
    },
  );

  it("Q-02 : borne la limite par défaut après normalisation d’un maximum négatif", () => {
    vi.stubEnv("DEFAULT_RESULT_LIMIT", "100");
    vi.stubEnv("MAX_RESULT_LIMIT", "-2");
    expect(loadConfig()).toMatchObject({ defaultResultLimit: 1, maxResultLimit: 1 });
  });
});

describe("Qualité — réponses ArcGIS dégradées", () => {
  it("ne répète pas une requête lorsque le budget parent est annulé pendant le premier appel", async () => {
    const controller = new AbortController();
    const mock = installMockArcgisClient([{
      match: () => { controller.abort(new Error("budget fictif épuisé")); return true; },
      body: { error: { code: 400 } },
    }]);
    restore = mock.restore;
    await expect(queryLayerRequest(params, { ...cfg, requestSignal: controller.signal }))
      .rejects.toThrow("budget fictif épuisé");
    expect(mock.client.callCount()).toBe(1);
  });

  it("préserve les géométries et remplace les propriétés GeoJSON nulles par un objet vide", async () => {
    const mock = installMockArcgisClient([{ match: "/query", body: loadFixture("../quality/arcgis-boundary-response") }]);
    restore = mock.restore;
    const result = await queryLayerRequest(params, cfg);
    expect(result).toMatchObject({ formatUsed: "geojson", features: [
      { geometry: null, properties: {} },
      { geometry: { type: "Point", coordinates: [0.001, 0] }, properties: { OBJECTID: 2 } },
    ] });
    expect(mock.client.callCount()).toBe(1);
  });

  it("Q-03 : conserve l’indicateur de troncature aussi pour une FeatureCollection GeoJSON", async () => {
    const mock = installMockArcgisClient([{ match: "/query", body: loadFixture("../quality/arcgis-boundary-response") }]);
    restore = mock.restore;
    await expect(queryLayerRequest(params, cfg)).resolves.toMatchObject({ rawExceeded: true });
  });

  it.each([undefined, false, "true"])("Q-03 : ne signale pas de troncature sans booléen true : %s", async exceededTransferLimit => {
    const mock = installMockArcgisClient([{
      match: "/query", body: { type: "FeatureCollection", features: [], exceededTransferLimit },
    }]);
    restore = mock.restore;
    await expect(queryLayerRequest(params, cfg)).resolves.toMatchObject({ rawExceeded: false });
  });
});
