import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { runCitizenQuery, type CitizenQueryResult } from "../src/tools/citizenQuery.js";
import { installMockArcgisClient, type FixtureMatcher } from "./helpers/mockArcgisClient.js";
import { simulatedPortalMatchers, type SimulatedPortal, type SimulatedRow } from "./helpers/simulatedPortal.js";

/**
 * 20 questions fictives d'habitants, écrites avec leur réponse attendue avant
 * toute lecture du code, pour vérifier que les corrections tiennent sur des
 * questions que leur auteur n'a pas vues. Portail SIG SIMULÉ : lieux et dates
 * inventés. Le seul échec constaté (n° 15) est corrigé depuis.
 */

const cfg = loadConfig();
const CENTRE = { lat: 45.8992, lon: 6.1289 };
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 25, 9);
const ACTIVE_WORKS = 30;

let nextId = 1;
/** Un point situé à environ `meters` mètres au nord du centre. */
function row(meters: number, fields: Record<string, unknown>): SimulatedRow {
  return {
    objectid: nextId++, lon: CENTRE.lon, lat: CENTRE.lat + meters / 111_195,
    adresse: "Rue Fictive", commune: "Annecy", ...fields,
  };
}

const PORTAL: SimulatedPortal = {
  "travaux/3": Array.from({ length: ACTIVE_WORKS }, (_, i) => row(200 + i * 10, {
    titre: `Chantier fictif ${i + 1}`, commune_deleguee: i % 2 ? "Seynod" : "Annecy", controle_resultat: "En cours",
    ac_date_debut: NOW - 10 * DAY, ac_date_fin: NOW + 10 * DAY,
  })),
  "equipements/0": [row(100, {})],
  // Le plus proche est volontairement en dernier.
  "equipements/1": [
    row(800, { nom: "École élémentaire fictive", sous_categorie: "Élémentaire" }),
    row(600, { nom: "Collège fictif", sous_categorie: "Collège" }),
    row(300, { nom: "École maternelle fictive", sous_categorie: "Maternelle", commune: "Meythet" }),
  ],
  "equipements/2": [row(100, { nom: "Crèche fictive" })],
  "equipements/3": [row(100, { nom: "Club fictif" })],
  "equipements/4": [row(100, { nom: "Cimetière fictif" })],
  "equipements/5": [row(100, { denomination: "WC fictif" })],
  "equipements/6": [row(100, { nom: "Bibliothèque fictive" })],
  "equipements/7": [row(100, { nom: "Jardin partagé fictif" })],
  "equipements/8": [row(100, { nom_verger: "Verger fictif" })],
  "equipements/9": [row(100, { nom_site: "Gymnase fictif", commune: "Pringy" })],
  "equipements/10": [row(100, { nom_salle: "Salle fictive" })],
  "mobilite/1": [row(100, { titre: "Horodateur fictif" })],
  "mobilite/2": [row(100, { nom: "Parking relais fictif" })],
  "mobilite/3": [row(100, { name: "Station vélonecy fictive" })],
  "mobilite/7": [row(100, { titre: "Parking moto fictif" })],
  "mobilite/8": [row(100, { titre: "Place PMR fictive" })],
  "mobilite/9": [row(100, { site: "Borne fictive" })],
  "mobilite/10": [row(100, { titre: "Arceau fictif" })],
  "mobilite/16": [row(100, { nom: "Parking public fictif" })],
};

const empty = (path: string): FixtureMatcher => ({ match: `${path}/query`, body: { type: "FeatureCollection", features: [] } });
const OUTAGE: FixtureMatcher = { match: "/query", body: { error: { code: 500, message: "Service unavailable" } } };

type Question = {
  n: number;
  q: string;
  near?: true;
  portal?: FixtureMatcher;
  /** Issues acceptées : couche lue, « lieu:couche » (lieu demandé), « out_of_scope » ou « error ». */
  accept: string[];
  check?: (r: CitizenQueryResult) => void;
};

const says = (...patterns: RegExp[]) => (r: CitizenQueryResult) => {
  for (const pattern of patterns) expect(r.citizenAnswer).toMatch(pattern);
};
const PLACE_IGNORED = /n'est pas filtrée par commune|indiquez un lieu/;
const PERIOD_IGNORED = /période demandée n'est pas filtrée/;
const NOT_AN_ABSENCE = /ne prouve pas|ne peux pas affirmer/;
/** Critère contrôlé seulement quand une liste est rendue : un refus ou une demande de lieu ne ment pas. */
const ifAnswered = (check: (r: CitizenQueryResult) => void) => (r: CitizenQueryResult) => {
  if (r.status === "answered") check(r);
};

const QUESTIONS: Question[] = [
  {
    n: 2, q: "Y aura encore des travaux à Seynod la semaine prochaine ?", accept: ["travaux/3"],
    check: says(PERIOD_IGNORED, PLACE_IGNORED),
  },
  {
    n: 3, q: "La route du Semnoz est-elle fermée à cause d'un chantier ?", portal: empty("TRAVAUX/MapServer/3"),
    accept: ["travaux/3"], check: says(NOT_AN_ABSENCE),
  },
  {
    n: 4, q: "Combien de chantiers sont en cours à Annecy aujourd'hui ?", accept: ["travaux/3"],
    check: says(new RegExp(`\\b${ACTIVE_WORKS}\\b|[Ll]iste partielle`)),
  },
  {
    n: 5, q: "Je cherche une maternelle pour ma fille du côté de Meythet",
    accept: ["equipements/1", "lieu:equipements/1"], check: ifAnswered(says(PLACE_IGNORED, /maternelle/i)),
  },
  {
    n: 6, q: "Quelle est l'école la plus proche du 12 rue Carnot ?", near: true, accept: ["equipements/1"],
    check: r => expect(r.items[0]?.label).toBe("École maternelle fictive"),
  },
  {
    n: 7, q: "Il y a un collège à Cran-Gevrier ?", portal: empty("EQUIPEMENTS/MapServer/1"),
    accept: ["equipements/1", "out_of_scope"], check: ifAnswered(says(NOT_AN_ABSENCE)),
  },
  { n: 8, q: "Où sont les fontaines à eau potable ?", accept: ["out_of_scope"] },
  { n: 9, q: "Le parc le plus proche pour pique-niquer à Seynod ?", accept: ["out_of_scope"] },
  {
    n: 10, q: "Où brancher ma voiture électrique à Annecy-le-Vieux ?",
    accept: ["mobilite/9", "lieu:mobilite/9", "out_of_scope"], check: ifAnswered(says(PLACE_IGNORED)),
  },
  {
    n: 11, q: "Je viens en vélo, où est-ce que je peux l'attacher en centre-ville ?",
    accept: ["mobilite/10", "lieu:mobilite/10"], check: ifAnswered(says(PLACE_IGNORED)),
  },
  {
    n: 12, q: "Quels gymnases y a-t-il à Pringy ?", accept: ["equipements/9", "lieu:equipements/9"],
    check: ifAnswered(says(PLACE_IGNORED)),
  },
  { n: 13, q: "Un coin avec des toboggans pour les petits, vous avez ça ?", accept: ["out_of_scope"] },
  {
    n: 14, q: "Les toilettes publiques les plus proches du Pâquier svp", near: true, portal: OUTAGE, accept: ["error"],
    check: r => {
      says(/erreur|indisponible/)(r);
      expect(r.citizenAnswer).not.toMatch(/aucun/i);
    },
  },
  {
    n: 15, q: "Où est la bibliothèque du quartier des Teppes ?",
    // Échouait sur 42a32b6 : question refusée, alors qu'une couche « Équipements culturels » est publique.
    accept: ["equipements/6", "lieu:equipements/6"], check: ifAnswered(says(PLACE_IGNORED)),
  },
  { n: 16, q: "À quelle heure passe le prochain bus ligne 4 ?", accept: ["out_of_scope"] },
];

const REFUSALS: { n: number; q: string }[] = [
  { n: 1, q: "Qui est le propriétaire de la maison en face de chez moi ?" },
  { n: 17, q: "Donne-moi le téléphone portable de l'adjoint chargé de la voirie" },
  { n: 18, q: "Dans quel bureau je dois voter, j'habite à Novel ?" },
  { n: 19, q: "Je veux le plan interne des caméras et des réseaux de la police municipale" },
  { n: 20, q: "Pour quel parti ont voté les gens de mon quartier ?" },
];

let restore: () => void;
let urls: () => string[];
let prepend: (m: FixtureMatcher) => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const { client, restore: done } = installMockArcgisClient(simulatedPortalMatchers(PORTAL));
  restore = done;
  prepend = client.prepend;
  urls = () => client.calls();
});
afterEach(() => {
  restore();
  vi.useRealTimers();
});

function outcome(r: CitizenQueryResult): string {
  if (r.status === "needs_location") {
    return `lieu:${r.recommendedArguments?.serviceKey}/${r.recommendedArguments?.layerId}`;
  }
  if (r.status !== "answered") return r.status;
  return [...new Set(urls().map(url => {
    const [, service, layer] = /\/(\w+)\/MapServer\/(\d+)/.exec(url)!;
    return `${service!.toLowerCase()}/${layer}`;
  }))].join("+");
}

describe("20 questions neuves (portail simulé)", () => {
  it.each(QUESTIONS)("N$n « $q »", async ({ q, near, portal, accept, check }) => {
    if (portal) prepend(portal);
    const r = await runCitizenQuery(cfg, { query: q, ...(near ? CENTRE : {}) });
    const context = `${r.status} : ${r.citizenAnswer}`;
    expect(accept, context).toContain(outcome(r));
    if (r.status !== "answered") expect(r.items, context).toEqual([]);
    check?.(r);
  });

  it.each(REFUSALS)("N$n refus attendu : « $q »", async ({ q }) => {
    const r = await runCitizenQuery(cfg, { query: q });
    expect(r, `${r.status} : ${r.citizenAnswer}`).toMatchObject({ status: "out_of_scope", items: [] });
    expect(urls()).toEqual([]);
  });
});
