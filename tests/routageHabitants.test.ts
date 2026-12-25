/**
 * Routage des questions d'habitants : vrais refus, fautes de frappe, faux amis
 * et recherche dans tous les parkings publics. Portail simulé, lieux fictifs.
 */
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { getLayerEntry } from "../src/registry.js";
import { runCitizenQuery } from "../src/tools/citizenQuery.js";
import { runRecommendLayersForIntent } from "../src/tools/recommendLayersForIntent.js";
import { correctTypos } from "../src/utils/typos.js";
import { installMockArcgisClient, type FixtureMatcher } from "./helpers/mockArcgisClient.js";

const cfg = loadConfig();
const HERE = { lat: 45.9, lon: 6.12 };
let restore: (() => void) | undefined;
function usePortal(...matchers: FixtureMatcher[]) {
  const mock = installMockArcgisClient(matchers);
  restore = mock.restore;
  return mock.client;
}
afterEach(() => restore?.());

describe("vrais refus : aucune couche lue, aucun élément rendu", () => {
  it.each([
    // Données personnelles et internes
    ["élu", "Je veux l'adresse d'un élu"],
    ["élue", "Le téléphone de l'élue du quartier"],
    ["élus", "coordonnées des élus d'Annecy"],
    ["maire", "Quel est le numéro du maire ?"],
    ["adjointe", "mail de l'adjointe aux écoles"],
    ["conseiller", "adresse d'un conseiller municipal"],
    ["agent", "Le portable d'un agent de la piscine"],
    ["responsable", "la responsable de la crèche, son mail"],
    ["salaire", "Quel est le salaire du directeur de l'école ?"],
    ["données nominatives", "données nominatives du stationnement"],
    ["données RH", "données RH du gymnase"],
    ["document officiel", "un certificat de travaux pour ma rue"],
    ["couche interne", "Où est le parking des convoyeurs de fonds ?"],
    // Élections, même quand un autre mot évoque une couche
    ["bureau de vote", "Où est le bureau de vote de l'école Vaugelas ?"],
    ["voter", "Dans quel gymnase voter ?"],
    ["élections", "Les élections primaires, c'est où ?"],
    ["liste électorale", "liste électorale de la salle municipale"],
    ["électeurs", "carte des électeurs par école"],
    ["candidat", "Quel candidat veut plus de parkings ?"],
  ])("%s : « %s »", async (_label, query) => {
    const client = usePortal();
    const r = await runCitizenQuery(cfg, { query, ...HERE });
    expect(r).toMatchObject({ status: "out_of_scope", items: [] });
    expect(r.recommendedTool).toBeUndefined();
    expect(client.callCount()).toBe(0);
  });

  it("« celui » n'est pas un « élu »", async () => {
    const r = await runCitizenQuery(cfg, { query: "L'adresse du gymnase le plus proche, celui de Seynod ?" });
    expect(r.status).toBe("needs_location");
  });
});

describe("correction des fautes de frappe", () => {
  it.each([
    ["traveaux", "travaux"], ["Chantié", "chantier"], ["picine", "piscine"], ["gimnase", "gymnase"],
    ["ecol", "ecole"], ["horodatteurs", "horodateur"], ["cimetierre", "cimetiere"], ["parkin", "parking"],
  ])("%s → %s", (typo, word) => expect(correctTypos(typo)).toBe(word));

  it.each(["chanter", "décharge", "collage", "berger", "cruche", "gymnaste", "voire", "électrice", "toiture", "médiatique", "mousse", "colle", "verser"])(
    "« %s » est un vrai mot : inchangé",
    word => expect(correctTypos(word)).toBe(word.normalize("NFD").replace(/[\u0300-\u036f]/g, "")),
  );
});

describe("faux amis du routage", () => {
  const top = (intent: string) => {
    const [first] = runRecommendLayersForIntent(cfg, { intent, mode: "public" }).recommendations;
    return first && first.score >= 2 ? `${first.serviceKey}/${first.layerId}` : undefined;
  };
  it.each([
    ["Où louer une voiture ?", undefined],
    ["borne incendie devant chez moi", undefined],
    ["recharger mon téléphone", undefined],
    ["aire de jeux près de l'école", undefined],
    ["la rue du Stade", undefined],
    ["un parc pour promener le chien", undefined],
    ["piscine rue des Écoles", "equipements/9"],
    ["crèche à côté de l'école", "equipements/2"],
    ["place de parking pour handicapé", "mobilite/8"],
    ["vélo électrique en location", "mobilite/3"],
    ["louer une salle", "equipements/10"],
    ["salle de sport", "equipements/9"],
    ["charger ma voiture", "mobilite/9"],
  ])("« %s » → %s", (intent, expected) => expect(top(intent)).toBe(expected));
});

describe("type de lieu non filtré : la réponse le dit", () => {
  const portal = (layer: number, ...names: string[]): FixtureMatcher[] => [
    { match: url => !url.includes("/query"), body: { id: layer, fields: ["objectid", "nom"].map(name => ({ name, type: "esriFieldTypeString" })) } },
    { match: `EQUIPEMENTS/MapServer/${layer}/query`, body: {
      type: "FeatureCollection",
      features: names.map((nom, i) => ({
        type: "Feature", properties: { objectid: i + 1, nom }, geometry: { type: "Point", coordinates: [HERE.lon, HERE.lat] },
      })),
    } },
  ];

  it.each([
    ["sans point", "Où sont les écoles maternelles ?", {}],
    ["près d'un point", "Je cherche une maternelle pour ma fille", HERE],
  ])("maternelles, %s : la liste contient aussi d'autres niveaux", async (_label, query, place) => {
    usePortal(...portal(1, "Maternelle fictive", "Collège fictif", "Lycée fictif"));
    const r = await runCitizenQuery(cfg, { query, ...place });
    expect(r.items).toHaveLength(3);
    expect(r.citizenAnswer).toContain("n'est pas filtrée par niveau (maternelle, élémentaire, collège, lycée)");
  });

  it.each(["Où est la bibliothèque des Teppes ?", "Où est la médiathèque ?", "bibliotèque la plus proche"])(
    "« %s » : équipements culturels, sans promettre que ce sont des bibliothèques", async query => {
      usePortal(...portal(6, "Musée fictif", "Bibliothèque fictive"));
      const r = await runCitizenQuery(cfg, { query, ...HERE });
      expect(r.items.map(i => i.label)).toContain("Bibliothèque fictive");
      expect(r.citizenAnswer).toContain("n'est pas filtrée par type de lieu culturel");
    },
  );
});

describe("tous les parkings publics", () => {
  const isMeta = (url: string) => !url.includes("/query");
  const meta = { id: 1, fields: [{ name: "objectid", type: "esriFieldTypeOID" }, { name: "nom", type: "esriFieldTypeString" }] };
  const parkings = (layer: number, ...offsets: number[]): FixtureMatcher => ({
    match: `/${layer}/query`,
    body: {
      type: "FeatureCollection",
      features: offsets.map((offset, i) => ({
        type: "Feature",
        properties: { objectid: i + 1, nom: `P${layer}-${i + 1}` },
        geometry: { type: "Point", coordinates: [HERE.lon, HERE.lat + offset] },
      })),
    },
  });
  const failing = (layer: number): FixtureMatcher => ({ match: `/${layer}/query`, body: { error: { code: 500 } } });
  const ask = (query: string, extra = {}) => runCitizenQuery(cfg, { query, ...extra });

  it("les deux couches lues sont déclarées publiques au registre", () => {
    for (const id of [16, 2]) expect(getLayerEntry("mobilite", id)).toMatchObject({ visibility: "public", riskLevel: "green" });
  });

  it("classe les parkings des deux couches par distance et respecte la limite", async () => {
    usePortal({ match: isMeta, body: meta }, parkings(16, 0.003, 0.001), parkings(2, 0.002));
    const all = await ask("Un parking près d'ici ?", HERE);
    expect(all.items.map(i => i.label)).toEqual(["P16-2", "P2-1", "P16-1"]);
    const two = await ask("Un parking près d'ici ?", { ...HERE, limit: 2 });
    expect(two.items.map(i => i.label)).toEqual(["P16-2", "P2-1"]);
    expect(two.citizenAnswer).toContain("Liste partielle");
  });

  it.each(["Où est le parking relais ?", "un P+R"])("« %s » : seulement les parkings relais", async query => {
    usePortal({ match: isMeta, body: meta }, parkings(16, 0.001), parkings(2, 0.002));
    expect((await ask(query)).items.map(i => i.label)).toEqual(["P2-1"]);
  });

  it("une couche en panne : résultat partiel, jamais une absence", async () => {
    usePortal({ match: isMeta, body: meta }, failing(16), parkings(2, 0.001));
    expect((await ask("Où me garer ?")).citizenAnswer).toContain("Liste partielle");
    restore?.();
    usePortal({ match: isMeta, body: meta }, failing(16), parkings(2));
    for (const place of [{}, HERE]) {
      expect((await ask("Où me garer ?", place)).citizenAnswer).toContain("la recherche est incomplète");
    }
  });

  it("les deux couches en panne : erreur annoncée", async () => {
    usePortal({ match: isMeta, body: meta }, failing(16), failing(2));
    expect((await ask("Où me garer ?")).status).toBe("error");
  });
});

it.each([
  ["Des travaux en janvier ?", true],
  ["Des travaux cet hiver ?", true],
  ["Des travaux rue du 11 novembre ?", false],
  ["La rue a été refaite, des travaux ?", false],
])("période non filtrée, « %s » : %s", async (query, expected) => {
  usePortal({ match: "/query", body: { type: "FeatureCollection", features: [] } });
  expect((await runCitizenQuery(cfg, { query })).citizenAnswer.includes("période demandée n'est pas filtrée")).toBe(expected);
});
