import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { runCitizenQuery, type CitizenQueryResult } from "../src/tools/citizenQuery.js";
import { AppError } from "../src/utils/errors.js";
import { installMockArcgisClient, type FixtureMatcher } from "./helpers/mockArcgisClient.js";
import { simulatedPortalMatchers, type SimulatedPortal, type SimulatedRow } from "./helpers/simulatedPortal.js";

/**
 * 60 nouvelles questions fictives d'habitants : fautes de frappe, langage
 * familier, adresse incomplète, commune déléguée. Portail SIG SIMULÉ : lieux,
 * adresses et dates sont inventés.
 *
 * `defect` et `severity` rappellent le défaut constaté sur 43ee0ee, corrigé
 * depuis : la question sert maintenant de non-régression.
 */

const cfg = loadConfig();
const HOTEL_DE_VILLE = { lat: 45.8992, lon: 6.1289 };
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 25, 9);

let nextId = 1;
/** Un point situé à environ `meters` mètres au nord de l'Hôtel de Ville. */
function row(meters: number, fields: Record<string, unknown>): SimulatedRow {
  return { objectid: nextId++, lon: HOTEL_DE_VILLE.lon, lat: HOTEL_DE_VILLE.lat + meters / 111_195, ...fields };
}
const place = (meters: number, field: string, name: string, commune = "Annecy") =>
  row(meters, { [field]: name, adresse: "Rue Fictive", commune });
const work = (meters: number, titre: string, commune: string) =>
  row(meters, {
    titre, adresse: "Rue Fictive", commune_deleguee: commune, controle_resultat: "En cours",
    ac_date_debut: NOW - 10 * DAY, ac_date_fin: NOW + 10 * DAY,
  });

const PORTAL: SimulatedPortal = {
  "travaux/3": [work(200, "Réseau d'eau fictif", "Annecy"), work(4000, "Trottoir fictif", "Seynod")],
  "equipements/0": [row(100, { adresse: "Rue Fictive" })],
  "equipements/1": [
    ...Array.from({ length: 30 }, (_, i) => place(1500 + i * 50, "nom", `École fictive ${i + 1}`)),
    place(4000, "nom", "École fictive de Cran", "Cran-Gevrier"),
  ],
  "equipements/2": [place(100, "nom", "Crèche fictive")],
  "equipements/3": [place(100, "nom", "Club fictif", "Annecy-le-Vieux")],
  "equipements/4": [place(500, "nom", "Cimetière fictif", "Meythet")],
  "equipements/5": [place(100, "denomination", "WC fictif")],
  "equipements/6": [place(100, "nom", "Musée fictif")],
  "equipements/7": [place(100, "nom", "Jardin partagé fictif")],
  "equipements/8": [row(100, { adresse: "Rue Fictive" })],
  "equipements/9": [place(200, "nom_site", "Gymnase fictif", "Seynod")],
  "equipements/10": [place(100, "nom_salle", "Salle fictive")],
  "mobilite/1": [place(100, "titre", "Horodateur fictif")],
  "mobilite/2": [place(2500, "nom", "Parking relais fictif")],
  "mobilite/3": [place(100, "name", "Station vélonecy fictive")],
  "mobilite/7": [place(100, "titre", "Parking moto fictif")],
  "mobilite/8": [place(100, "titre", "Place PMR fictive")],
  "mobilite/9": [place(100, "site", "Borne fictive")],
  // Plus d'arceaux que le portail n'en rend en un appel ; le plus proche en dernier.
  "mobilite/10": [
    ...Array.from({ length: 500 }, (_, i) => place(3000 + i, "titre", `Arceau éloigné fictif ${i + 1}`)),
    place(50, "titre", "Arceau voisin fictif"),
  ],
  "mobilite/16": [place(300, "nom", "Parking public fictif")],
};

const isQuery = (path: string) => (url: string) => url.includes(`${path}/query`);
/** Le portail refuse le filtre de distance : le serveur se rabat sur une liste large. */
const SPATIAL_REFUSED: FixtureMatcher = {
  match: url => url.includes("/query") && url.includes("distance="),
  body: { error: { code: 400, message: "Invalid or missing input parameters." } },
};
const EMPTY = (path: string): FixtureMatcher => ({ match: isQuery(path), body: { type: "FeatureCollection", features: [] } });
const TIMEOUT: FixtureMatcher = { match: "/query", throwError: new AppError("ARCGIS_ERROR", "Délai dépassé.") };
const HTTP_500: FixtureMatcher = { match: "/query", body: { error: { code: 500, message: "Service unavailable" } } };
/** Un chantier actif existe, mais le portail ne donne pas son emplacement. */
const WORK_WITHOUT_LOCATION: FixtureMatcher = {
  match: isQuery("TRAVAUX/MapServer/3"),
  body: {
    type: "FeatureCollection",
    features: [{
      type: "Feature", geometry: null,
      properties: {
        objectid: 1, titre: "Chantier fictif sans emplacement", adresse: "Rue Fictive", commune_deleguee: "Annecy",
        controle_resultat: "En cours", ac_date_debut: NOW - DAY, ac_date_fin: NOW + DAY,
      },
    }],
  },
};

type Defect =
  | "absence" // vide, panne ou coupure présentée comme une absence
  | "mauvaise couche" // réponse affirmée, mais sur un autre sujet
  | "refus à tort" // le SIG a la donnée, la question est refusée
  | "critère ignoré"; // période, tarif ou disponibilité ignorés sans le dire

type Question = {
  n: number;
  q: string;
  defect?: Defect;
  severity?: "haute" | "moyenne" | "basse";
  near?: true;
  portal?: FixtureMatcher[];
  /** Issues acceptées : couche lue, « lieu:couche » (lieu demandé), « out_of_scope » ou « error ». */
  accept: string[];
  check?: (r: CitizenQueryResult) => void;
};

/** Attente d'origine : l'une OU l'autre couche. Les deux sont maintenant exigées. */
const PARKING = ["mobilite/16+mobilite/2"];
const says = (pattern: RegExp) => (r: CitizenQueryResult) => expect(r.citizenAnswer).toMatch(pattern);
const notFilteredByPlace = says(/n'est pas filtrée par commune|indiquez un lieu/);
const notGuaranteed = says(/Je ne peux pas garantir les horaires, tarifs ou disponibilités/);
const periodNotFiltered = says(/période demandée n'est pas filtrée/);
const finds = (label: string) => (r: CitizenQueryResult) => expect(r.items.map(i => i.label)).toContain(label);

const FAUTES: Question[] = [
  { n: 1, q: "Ou son les toilete publique ?", accept: ["equipements/5"], check: finds("WC fictif") },
  { n: 2, q: "ya til des traveaux dans ma rue", defect: "refus à tort", severity: "moyenne", accept: ["travaux/3"] },
  { n: 3, q: "chantié rue Vaugela, sa dure jusqua quand", defect: "refus à tort", severity: "moyenne", accept: ["travaux/3"] },
  { n: 4, q: "Ou garé ma voiture ?", defect: "refus à tort", severity: "moyenne", accept: PARKING },
  { n: 5, q: "parkin relai", accept: ["mobilite/2"] },
  { n: 6, q: "Ou es la picine municipale", defect: "refus à tort", severity: "moyenne", accept: ["equipements/9"] },
  { n: 7, q: "borne de rechargemant voiture electrike", accept: ["mobilite/9"], check: finds("Borne fictive") },
  { n: 8, q: "ecol primère a coté", defect: "refus à tort", severity: "moyenne", accept: ["lieu:equipements/1"] },
  { n: 9, q: "creches municipal", accept: ["equipements/2"], check: finds("Crèche fictive") },
  { n: 10, q: "Ou sont les horodatteurs ?", defect: "refus à tort", severity: "basse", accept: ["mobilite/1"] },
  { n: 11, q: "cimetierre", defect: "refus à tort", severity: "basse", accept: ["equipements/4"] },
  {
    n: 12, q: "stationement velo le plus proche", defect: "absence", severity: "haute", near: true,
    portal: [SPATIAL_REFUSED], accept: ["mobilite/10"],
    // L'arceau à 50 m est au-delà de la liste rendue : le trouver, ou dire que la recherche est incomplète.
    check: r => {
      if (r.items.length === 0) expect(r.citizenAnswer).toMatch(/incompl|partielle|ne peux pas affirmer/);
    },
  },
  { n: 13, q: "place handicapés", accept: ["mobilite/8"], check: finds("Place PMR fictive") },
  { n: 14, q: "gimnase le plus proche", defect: "refus à tort", severity: "moyenne", near: true, accept: ["equipements/9"] },
  { n: 15, q: "la rue Someiller es fermé ?", accept: ["travaux/3"] },
];

const FAMILIER: Question[] = [
  { n: 16, q: "c koi ces travaux devant chez moi ??", near: true, accept: ["travaux/3"], check: finds("Réseau d'eau fictif") },
  {
    n: 17, q: "Y'a moyen de se garer gratos au centre ?", defect: "critère ignoré", severity: "basse",
    accept: PARKING, check: notGuaranteed,
  },
  { n: 18, q: "Y a des chiottes dans le coin ?", defect: "refus à tort", severity: "basse", near: true, accept: ["equipements/5"] },
  { n: 19, q: "Où je peux poser ma bagnole ?", defect: "refus à tort", severity: "basse", accept: PARKING },
  { n: 20, q: "Où taper un foot avec les potes ?", defect: "refus à tort", severity: "basse", accept: ["equipements/9"] },
  {
    n: 21, q: "C'est quand que les travaux y finissent, j'en ai marre", accept: ["travaux/3"],
    check: r => expect(r.items[0]?.properties?.date_fin_iso).toBe("2027-01-04T09:00:00.000Z"),
  },
  { n: 22, q: "Il est où le skate park ?", defect: "mauvaise couche", severity: "haute", accept: ["equipements/9", "out_of_scope"] },
  { n: 23, q: "Où balader le chien, y a un parc pas loin ?", near: true, accept: ["out_of_scope"] },
  { n: 24, q: "Ma caisse électrique est à plat, je branche où ?", accept: ["mobilite/9"] },
  { n: 25, q: "Vous louez des salles pour un anniv ?", defect: "mauvaise couche", severity: "haute", accept: ["equipements/10"] },
  {
    n: 26, q: "Un parking dans le coin, vite !", defect: "absence", severity: "haute", near: true, accept: PARKING,
    // Un parking public est à 300 m ; le relais, seul interrogé, est à 2,5 km.
    check: finds("Parking public fictif"),
  },
  { n: 27, q: "J'ai paumé mon chat, y a une fourrière ?", accept: ["out_of_scope"] },
  { n: 28, q: "Ça bouchonne avenue de Genève, y a un chantier ou quoi ?", accept: ["travaux/3"], check: notFilteredByPlace },
  {
    n: 29, q: "Y'a une crèche dispo pour le petit ?", defect: "critère ignoré", severity: "basse",
    accept: ["equipements/2"], check: notGuaranteed,
  },
  { n: 30, q: "Je recharge où ma carte de bus ?", defect: "mauvaise couche", severity: "haute", accept: ["out_of_scope"] },
];

const ADRESSE: Question[] = [
  { n: 31, q: "Travaux rue de la Rép", accept: ["travaux/3"], check: notFilteredByPlace },
  { n: 32, q: "école au 12 rue", accept: ["equipements/1"], check: r => { notFilteredByPlace(r); says(/Liste partielle/)(r); } },
  { n: 33, q: "toilettes vers la gare", accept: ["equipements/5", "lieu:equipements/5"], check: says(/[Pp]récisez un lieu|indiquez un lieu/) },
  { n: 34, q: "parking à côté du", accept: ["lieu:mobilite/2", "lieu:mobilite/16"] },
  { n: 35, q: "je suis au 8 avenue, elle est où la borne électrique la plus proche", accept: ["lieu:mobilite/9"] },
  {
    n: 36, q: "3 bis rue Carnot, des travaux ?", defect: "absence", severity: "haute", near: true,
    portal: [SPATIAL_REFUSED, WORK_WITHOUT_LOCATION], accept: ["travaux/3"],
    // Un chantier actif a été écarté faute d'emplacement : le dire, ne pas conclure à l'absence.
    check: says(/incompl|ne peux pas affirmer|emplacement|sans localisation/),
  },
  { n: 37, q: "pharmacie boulevard du", accept: ["out_of_scope"] },
  { n: 38, q: "chemin des je sais plus quoi, route coupée ?", accept: ["travaux/3"], check: notFilteredByPlace },
  { n: 39, q: "place de la mairie, c'est barré ?", defect: "refus à tort", severity: "moyenne", accept: ["travaux/3"] },
  { n: 40, q: "près du lac, des toilettes ?", accept: ["lieu:equipements/5"] },
  { n: 41, q: "l'école rue Vaugelas elle est ouverte ?", accept: ["equipements/1"], check: notGuaranteed },
  {
    n: 42, q: "École proche du 5 impasse", defect: "absence", severity: "moyenne", near: true, accept: ["equipements/1"],
    // La première école est à 1,5 km, hors du rayon par défaut (1 km), que la réponse doit annoncer.
    check: r => {
      if (r.items.length === 0) expect(r.citizenAnswer).toMatch(/1\s?000\s?m|1\s?km|rayon/);
    },
  },
  { n: 43, q: "Le gymnase rue des Écoles", defect: "mauvaise couche", severity: "haute", accept: ["equipements/9"] },
  { n: 44, q: "le parking de la rue Sommeil..., il est fermé ?", accept: PARKING, check: notGuaranteed },
  {
    n: 45, q: "WC autour du 14 quai", defect: "absence", severity: "moyenne", near: true,
    portal: [EMPTY("EQUIPEMENTS/MapServer/5")], accept: ["equipements/5"],
    check: says(/ne peux pas affirmer|ne (prouve|signifie) pas|ne veut pas dire|incompl/),
  },
];

const COMMUNE: Question[] = [
  {
    n: 46, q: "Des travaux à Meythet ?", portal: [HTTP_500], accept: ["error"],
    check: r => { says(/indisponible/)(r); expect(r.citizenAnswer).not.toMatch(/aucun/i); },
  },
  { n: 47, q: "École à Cran-Gevrier", accept: ["equipements/1"], check: r => { notFilteredByPlace(r); says(/Liste partielle/)(r); } },
  { n: 48, q: "toilettes à Annecy-le-Vieux", accept: ["equipements/5"], check: notFilteredByPlace },
  {
    n: 49, q: "Une crèche sur Pringy", portal: [TIMEOUT], accept: ["error"],
    check: r => { says(/erreur est survenue/)(r); expect(r.citizenAnswer).not.toMatch(/aucun/i); },
  },
  { n: 50, q: "Cimetière de Meythet", accept: ["equipements/4"], check: finds("Cimetière fictif") },
  { n: 51, q: "Parking relais Seynod", accept: ["mobilite/2"], check: notFilteredByPlace },
  {
    n: 52, q: "Y'aura des travaux à Seynod cet été ?", defect: "critère ignoré", severity: "moyenne",
    accept: ["travaux/3"], check: periodNotFiltered,
  },
  {
    n: 53, q: "C'est quoi l'adresse du gymnase, celui de Seynod ?", defect: "refus à tort", severity: "haute",
    accept: ["equipements/9"],
  },
  { n: 54, q: "Une déchetterie à Pringy ?", accept: ["out_of_scope"] },
  { n: 55, q: "club seniors Annecy le Vieux", accept: ["equipements/3"], check: finds("Club fictif") },
  {
    n: 56, q: "Jardins partagés à Cran", defect: "absence", severity: "moyenne",
    portal: [EMPTY("EQUIPEMENTS/MapServer/7")], accept: ["equipements/7", "error"],
    // Toute la couche revient vide : cela ne dit rien de Cran-Gevrier.
    check: r => {
      if (r.status === "answered") says(/ne peux pas affirmer|ne (prouve|signifie) pas|ne veut pas dire|incompl/)(r);
    },
  },
  { n: 57, q: "Un verger communal à Meythet ?", defect: "refus à tort", severity: "moyenne", accept: ["equipements/8"] },
  { n: 58, q: "La salle des fêtes de Pringy", defect: "refus à tort", severity: "moyenne", accept: ["equipements/10"] },
  {
    n: 59, q: "Une aire de jeux pour les enfants à Meythet ?", defect: "mauvaise couche", severity: "haute",
    accept: ["out_of_scope"],
  },
  { n: 60, q: "Location appartement Annecy-le-Vieux", defect: "mauvaise couche", severity: "haute", accept: ["out_of_scope"] },
];

let restore: () => void;
let layersRead: () => string[];
let prepend: (m: FixtureMatcher) => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const { client, restore: done } = installMockArcgisClient(simulatedPortalMatchers(PORTAL));
  restore = done;
  prepend = client.prepend;
  layersRead = () => [
    ...new Set(client.calls().map(url => {
      const [, service, layer] = /\/(\w+)\/MapServer\/(\d+)/.exec(url)!;
      return `${service!.toLowerCase()}/${layer}`;
    })),
  ];
});
afterEach(() => {
  restore();
  vi.useRealTimers();
});

function outcome(r: CitizenQueryResult): string {
  if (r.status === "answered") return layersRead().join("+");
  if (r.status === "needs_location") {
    return `lieu:${r.recommendedArguments?.serviceKey}/${r.recommendedArguments?.layerId}`;
  }
  return r.status;
}

describe.each([
  ["fautes de frappe", FAUTES],
  ["langage familier", FAMILIER],
  ["adresse incomplète", ADRESSE],
  ["commune déléguée", COMMUNE],
])("60 questions d'habitants (portail simulé) : %s", (_theme, questions) => {
  it.each(questions.map(question => ({
    ...question,
    tag: question.defect ? ` [${question.defect}, ${question.severity}]` : "",
  })))("N$n « $q »$tag", async ({ q, near, portal = [], accept, check }) => {
    // `prepend` empile : le premier de la liste doit rester prioritaire.
    for (const matcher of [...portal].reverse()) prepend(matcher);
    const r = await runCitizenQuery(cfg, { query: q, ...(near ? HOTEL_DE_VILLE : {}) });
    const context = `${r.status} : ${r.citizenAnswer}`;
    expect(accept, context).toContain(outcome(r));
    if (r.status !== "answered") expect(r.items, context).toEqual([]);
    check?.(r);
  });
});
