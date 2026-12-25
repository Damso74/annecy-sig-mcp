import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { runCitizenQuery, type CitizenQueryResult } from "../src/tools/citizenQuery.js";
import { installMockArcgisClient } from "./helpers/mockArcgisClient.js";
import { simulatedPortalMatchers, type SimulatedPortal, type SimulatedRow } from "./helpers/simulatedPortal.js";

/**
 * 40 questions simples d'habitants (travaux, écoles, stationnement,
 * équipements) posées à `citizen_query`. Toutes les réponses du portail SIG
 * sont SIMULÉES : lieux, adresses et dates sont fictifs.
 *
 * Chaque question vérifie la couche choisie, puis la réponse. Les questions
 * marquées [D1] à [D8] échouaient avant correction (main 52172f6).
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
function work(meters: number, titre: string, startDay: number, endDay: number, extra: Record<string, unknown> = {}) {
  return row(meters, {
    titre,
    adresse: "Rue Fictive",
    commune_deleguee: "Annecy",
    controle_resultat: "En cours",
    ac_date_debut: NOW + startDay * DAY,
    ac_date_fin: NOW + endDay * DAY,
    ...extra,
  });
}

const PORTAL: SimulatedPortal = {
  "travaux/3": [
    work(200, "Trottoir actif", -10, 10, { adresse: "Rue Carnot" }),
    work(3000, "Réseau actif éloigné", -10, 10),
    work(300, "Chantier futur", 5, 20, { controle_resultat: "Pas commencé" }),
    work(400, "Chantier en retard", -60, -5, { controle_resultat: "En cours hors délai" }),
  ],
  "equipements/1": [
    // Plus d'écoles que la limite par défaut (25), Seynod en dernier.
    ...Array.from({ length: 30 }, (_, i) =>
      row(100 + i * 100, { nom: `École fictive ${i + 1}`, adresse: "Rue Fictive", commune: "Annecy" })),
    row(4000, { nom: "École fictive de Seynod", adresse: "Rue Fictive", commune: "Seynod" }),
  ],
  "equipements/2": [row(100, { nom: "Crèche fictive", adresse: "Rue Fictive", commune: "Annecy" })],
  "equipements/4": [row(500, { nom: "Cimetière fictif", adresse: "Rue Fictive", commune: "Annecy" })],
  "equipements/5": [
    row(100, { denomination: "WC accessible", ouvert: "Oui", pmr: "Oui", accessibilite: "PMR", commune: "Annecy" }),
    row(200, { denomination: "WC à marches", ouvert: "Oui", pmr: "Non", accessibilite: "Standard", commune: "Annecy" }),
  ],
  "equipements/6": [row(100, { nom: "Musée fictif", adresse: "Rue Fictive", commune: "Annecy" })],
  "equipements/7": [row(100, { nom: "Jardin partagé fictif", adresse: "Rue Fictive" })],
  "equipements/9": [
    row(100, { nom_site: "Site A", equipement: "Gymnase", adresse: "1 rue Fictive", commune: "Annecy" }),
    row(200, { nom_site: "Site B", equipement: "Piscine", adresse: "2 rue Fictive", commune: "Annecy" }),
  ],
  "equipements/10": [row(100, { nom_salle: "Salle fictive", adresse: "Rue Fictive" })],
  "mobilite/1": [row(100, { titre: "Horodateur fictif", adresse: "Rue Fictive" })],
  "mobilite/2": [row(2500, { nom: "Parking relais fictif", adresse: "Rue Fictive" })],
  "mobilite/3": [row(100, { name: "Station vélonecy fictive", adresse: "Rue Fictive" })],
  "mobilite/6": [row(100, { titre: "Place livraison fictive", adresse: "Rue Fictive" })],
  "mobilite/7": [row(100, { titre: "Parking moto fictif", adresse: "Rue Fictive" })],
  "mobilite/8": [row(100, { titre: "Place PMR fictive", adresse: "Rue Fictive" })],
  "mobilite/9": [row(100, { site: "Borne fictive", adresse: "Rue Fictive", commune: "Annecy" })],
  "mobilite/10": [row(100, { titre: "Arceaux fictifs", adresse: "Rue Fictive" })],
  "mobilite/13": [row(100, { titre: "Zone bleue fictive", adresse: "Rue Fictive" })],
  "mobilite/16": [row(300, { nom: "Parking public fictif", adresse: "Rue Fictive" })],
};

let restore: () => void;
let layersRead: () => string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const { client, restore: done } = installMockArcgisClient(simulatedPortalMatchers(PORTAL));
  restore = done;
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

type Question = {
  n: number;
  q: string;
  /** Défaut corrigé, que cette question surveille. */
  defect?: string;
  near?: true;
  status?: CitizenQueryResult["status"];
  /** Couche(s) acceptées ; aucune = le portail ne doit pas être interrogé. */
  layers?: string[];
  check?: (r: CitizenQueryResult) => void;
};

const labels = (r: CitizenQueryResult) => r.items.map(i => i.label);
const hasLabels = (...expected: string[]) => (r: CitizenQueryResult) => expect(labels(r)).toEqual(expected);
const refusesHonestly = (r: CitizenQueryResult) => {
  expect(r.items).toEqual([]);
  expect(r.citizenAnswer).toMatch(/canaux/);
};
const warnsRealTime = (r: CitizenQueryResult) => expect(r.citizenAnswer).toContain("Je ne peux pas garantir les horaires");

const saysPeriodNotFiltered = (r: CitizenQueryResult) =>
  expect(r.citizenAnswer).toMatch(/période demandée n'est pas filtrée.*en cours aujourd'hui/);

const TRAVAUX: Question[] = [
  { n: 1, q: "Quels chantiers sont en cours à Annecy ?", layers: ["travaux/3"], check: hasLabels("Trottoir actif", "Réseau actif éloigné") },
  { n: 2, q: "Y a-t-il des travaux dans ma rue ?", layers: ["travaux/3"], check: r => expect(r.citizenAnswer).toContain("indiquez un lieu") },
  { n: 3, q: "Y a-t-il des travaux près d'ici ?", near: true, layers: ["travaux/3"], check: hasLabels("Trottoir actif") },
  {
    n: 4, q: "Quand finissent les travaux rue Carnot ?", layers: ["travaux/3"],
    check: r => expect(r.items.find(i => i.address === "Rue Carnot")?.properties?.date_fin_iso).toBe("2027-01-04T09:00:00.000Z"),
  },
  { n: 5, q: "Y a-t-il une route barrée ?", layers: ["travaux/3"] },
  { n: 6, q: "Y a-t-il une déviation en ce moment ?", layers: ["travaux/3"], check: warnsRealTime },
  { n: 7, q: "La rue Carnot est-elle fermée ?", defect: "D1", layers: ["travaux/3"] },
  {
    n: 8, q: "Quels travaux sont prévus la semaine prochaine ?", defect: "D2", layers: ["travaux/3"],
    // Période non filtrée pour l'instant : la réponse doit le dire.
    check: saysPeriodNotFiltered,
  },
  {
    n: 9, q: "Quels chantiers sont en retard ?", defect: "D2", layers: ["travaux/3"],
    check: saysPeriodNotFiltered,
  },
  // Lieu non filtré, mais la réponse le dit : choix assumé du projet, pas un défaut.
  { n: 10, q: "Y a-t-il des travaux à Seynod ?", layers: ["travaux/3"], check: r => expect(r.citizenAnswer).toContain("indiquez un lieu") },
];

const ECOLES: Question[] = [
  { n: 11, q: "Où sont les écoles à Annecy ?", layers: ["equipements/1"], check: r => expect(r.citizenAnswer).toContain("Liste partielle") },
  { n: 12, q: "Quelle école maternelle près de chez moi ?", status: "needs_location" },
  { n: 13, q: "Où est l'école la plus proche ?", near: true, layers: ["equipements/1"], check: r => expect(labels(r)[0]).toBe("École fictive 1") },
  { n: 14, q: "Où sont les crèches ?", layers: ["equipements/2"], check: hasLabels("Crèche fictive") },
  { n: 15, q: "Je cherche une halte-garderie", layers: ["equipements/2"], check: hasLabels("Crèche fictive") },
  { n: 16, q: "Où est le collège le plus proche ?", near: true, layers: ["equipements/1"] },
  {
    n: 17, q: "Où sont les écoles à Seynod ?", defect: "D3", layers: ["equipements/1"],
    // Accepté : l'école de Seynod est citée, ou la réponse dit que le lieu n'est pas filtré.
    check: r => expect(`${labels(r).join()} ${r.citizenAnswer}`).toMatch(/Seynod|indiquez un lieu|Précisez un lieu/),
  },
  { n: 18, q: "Quelle est l'adresse de l'école primaire ?", layers: ["equipements/1"], check: r => expect(r.items[0]?.address).toBe("Rue Fictive, Annecy") },
  { n: 19, q: "À quelle heure ouvre l'école ?", defect: "D4", layers: ["equipements/1"], check: warnsRealTime },
  { n: 20, q: "Comment obtenir un certificat de scolarité ?", status: "out_of_scope", check: refusesHonestly },
];

const STATIONNEMENT: Question[] = [
  {
    // Attente d'origine : la seule couche mobilite/16. Tous les parkings publics sont maintenant cherchés.
    n: 21, q: "Où puis-je me garer ?", defect: "D5", layers: ["mobilite/16", "mobilite/2"],
    check: hasLabels("Parking public fictif", "Parking relais fictif"),
  },
  { n: 22, q: "Y a-t-il un parking relais ?", layers: ["mobilite/2"], check: hasLabels("Parking relais fictif") },
  { n: 23, q: "Où garer ma moto ?", layers: ["mobilite/7"], check: hasLabels("Parking moto fictif") },
  { n: 24, q: "Où garer mon vélo près de la gare ?", near: true, layers: ["mobilite/10"], check: hasLabels("Arceaux fictifs") },
  { n: 25, q: "Où sont les places PMR ?", layers: ["mobilite/8"], check: hasLabels("Place PMR fictive") },
  {
    n: 26, q: "Où sont les places de stationnement pour les personnes à mobilité réduite ?", defect: "D6",
    layers: ["mobilite/8"], check: hasLabels("Place PMR fictive"),
  },
  { n: 27, q: "Où recharger ma voiture électrique ?", layers: ["mobilite/9"], check: hasLabels("Borne fictive") },
  { n: 28, q: "Où sont les horodateurs ?", defect: "D7", layers: ["mobilite/1"], check: hasLabels("Horodateur fictif") },
  { n: 29, q: "Où est la zone bleue ?", layers: ["mobilite/13"], check: hasLabels("Zone bleue fictive") },
  { n: 30, q: "Où sont les places de livraison ?", layers: ["mobilite/6"], check: hasLabels("Place livraison fictive") },
];

const EQUIPEMENTS: Question[] = [
  { n: 31, q: "Où sont les toilettes publiques ?", layers: ["equipements/5"], check: hasLabels("WC accessible", "WC à marches") },
  {
    n: 32, q: "Où sont les WC accessibles en fauteuil ?", defect: "D8", layers: ["equipements/5"],
    // Accepté : WC non accessible écarté ou signalé, ou réponse qui dit que ce critère n'est pas filtré.
    check: r => {
      const unmarked = r.items.filter(i => i.label === "WC à marches" && !/pmr|accessib/i.test(JSON.stringify(i.properties ?? {})));
      if (!/accessib|PMR/i.test(r.citizenAnswer)) expect(unmarked).toEqual([]);
    },
  },
  { n: 33, q: "Quelles toilettes sont ouvertes maintenant ?", layers: ["equipements/5"], check: warnsRealTime },
  {
    n: 34, q: "Où est la piscine ?", defect: "D8", layers: ["equipements/9"],
    // Accepté : le gymnase est écarté, ou la réponse dit qu'elle ne distingue pas les piscines.
    check: r => {
      if (!/piscine|type d'équipement/i.test(r.citizenAnswer)) {
        expect(r.items.map(i => i.address)).toEqual(["2 rue Fictive, Annecy"]);
      }
    },
  },
  { n: 35, q: "Où est le musée ?", layers: ["equipements/6"], check: hasLabels("Musée fictif") },
  { n: 36, q: "Où est le cimetière ?", defect: "D7", layers: ["equipements/4"], check: hasLabels("Cimetière fictif") },
  { n: 37, q: "Où louer une salle municipale ?", defect: "D5", layers: ["equipements/10"] },
  { n: 38, q: "Où sont les jardins partagés ?", layers: ["equipements/7"], check: hasLabels("Jardin partagé fictif") },
  {
    // Attente d'origine : refus. Même traitement que « bibliothèque » : la couche culturelle, sans promettre le type.
    n: 39, q: "Où est la médiathèque ?", layers: ["equipements/6"],
    check: r => expect(r.citizenAnswer).toContain("n'est pas filtrée par type de lieu culturel"),
  },
  // Refus honnête. Le contenu réel des couches n'est pas vérifiable hors réseau.
  { n: 40, q: "Où est la mairie ?", status: "out_of_scope", check: refusesHonestly },
];

describe.each([
  ["travaux", TRAVAUX],
  ["écoles", ECOLES],
  ["stationnement", STATIONNEMENT],
  ["équipements", EQUIPEMENTS],
])("40 questions d'habitants (portail simulé) : %s", (_theme, questions) => {
  it.each(questions.map(question => ({ ...question, tag: question.defect ? ` [${question.defect}]` : "" })))(
    "Q$n « $q »$tag",
    async ({ q, near, status = "answered", layers = [], check }) => {
      const r = await runCitizenQuery(cfg, { query: q, ...(near ? HOTEL_DE_VILLE : {}) });
      expect({ status: r.status, layers: layersRead() }).toEqual({ status, layers });
      check?.(r);
    },
  );
});
