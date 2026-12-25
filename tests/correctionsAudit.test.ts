/** Cas limites des corrections de l'audit du 25/12/2026. Aucun appel réseau. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { asksRealTimeInfo, isWorksIntent, runCitizenQuery } from "../src/tools/citizenQuery.js";
import { buildWorkQualityFlags } from "../src/tools/queryLayer.js";
import { runRecommendLayersForIntent } from "../src/tools/recommendLayersForIntent.js";
import { annecyIsoDay, parseIsoDayOrToday } from "../src/utils/dates.js";
import { distanceToGeometryMeters, haversineMeters } from "../src/utils/distance.js";
import { installMockArcgisClient } from "./helpers/mockArcgisClient.js";

const cfg = loadConfig();
const LAT = 45.9;
const LON = 6.12;
const ring = (half: number) => [
  [LON - half, LAT - half], [LON + half, LAT - half], [LON + half, LAT + half], [LON - half, LAT + half], [LON - half, LAT - half],
];

afterEach(() => vi.useRealTimers());

describe("distanceToGeometryMeters", () => {
  const edge = haversineMeters(LAT, LON, LAT, LON + 0.001);
  const line = [[LON + 0.001, LAT - 0.02], [LON + 0.001, LAT + 0.02]];

  it.each([
    ["polygone GeoJSON", { type: "Polygon", coordinates: [ring(0.01)] }],
    ["polygone Esri", { rings: [ring(0.01)] }],
    ["multipolygone, second élément", { type: "MultiPolygon", coordinates: [[ring(0.01).map(([x, y]) => [x! + 1, y!])], [ring(0.01)]] }],
  ])("vaut 0 dans un %s", (_label, geometry) => {
    expect(distanceToGeometryMeters(LAT, LON, geometry)).toBe(0);
  });

  it.each([
    ["ligne GeoJSON", { type: "LineString", coordinates: line }],
    ["multiligne", { type: "MultiLineString", coordinates: [line] }],
    ["ligne Esri", { paths: [line] }],
    ["trou d'un polygone", { type: "Polygon", coordinates: [ring(0.01), ring(0.001)] }],
    ["point GeoJSON", { type: "Point", coordinates: [LON + 0.001, LAT] }],
    ["point Esri", { x: LON + 0.001, y: LAT }],
  ])("mesure jusqu'au bord le plus proche : %s", (_label, geometry) => {
    expect(distanceToGeometryMeters(LAT, LON, geometry)).toBeCloseTo(edge, 1);
  });

  it.each([null, undefined, {}, { type: "Point", coordinates: [] }, { rings: [] }, { type: "Polygon", coordinates: [[null]] }])(
    "géométrie inexploitable %j : null", geometry => {
      expect(distanceToGeometryMeters(LAT, LON, geometry)).toBeNull();
    },
  );
});

describe("dates à l'heure d'Annecy", () => {
  it("suit l'heure d'hiver et l'heure d'été", () => {
    expect(annecyIsoDay(new Date("2026-01-01T22:59:00Z"))).toBe("2026-01-01");
    expect(annecyIsoDay(new Date("2026-01-01T23:00:00Z"))).toBe("2026-01-02");
    expect(annecyIsoDay(new Date("2026-07-01T22:00:00Z"))).toBe("2026-07-02");
  });

  it("garde le jour écrit, avec ou sans heure", () => {
    expect(parseIsoDayOrToday("2028-02-29")).toBe("2028-02-29");
    expect(parseIsoDayOrToday("2026-07-02T00:30:00+02:00")).toBe("2026-07-02");
  });

  it.each(["2026-02-31", "2026-02-31T10:00:00Z", "2026-13-01", "demain"])("refuse « %s »", raw => {
    expect(() => parseIsoDayOrToday(raw)).toThrow(/Date invalide/);
  });

  it("vue interne : une date de fin vide n'inverse pas les dates", () => {
    expect(buildWorkQualityFlags({ ac_date_debut: Date.UTC(2026, 5, 1), ac_date_fin: null }).invalidDateOrder).toBeUndefined();
    expect(buildWorkQualityFlags({ ac_date_debut: 1.8e12, ac_date_fin: 1.7e12 }).invalidDateOrder).toBe(true);
  });
});

describe("intentions des habitants", () => {
  it.each([
    "La rue Carnot est-elle fermée ?",
    "Est-ce que l'avenue de Genève est barrée aujourd'hui ?",
    "Bonjour, pourquoi la rue Royale est fermée ?",
  ])("« %s » : travaux", q => expect(isWorksIntent(q)).toBe(true));

  it.each([
    "La piscine de la rue des Marquisats est-elle fermée ?",
    "L'école rue Vaugelas est-elle fermée ?",
    "À quelle heure ferme la piscine de la rue Carnot ?",
    "La rue Carnot est fermée, où me garer ?",
  ])("« %s » : pas une question travaux", q => expect(isWorksIntent(q)).toBe(false));

  it.each(["À quelle heure ferme la piscine ?", "À quelle heure ouvre l'école ?"])(
    "« %s » : horaire non garanti", q => expect(asksRealTimeInfo(q)).toBe(true));

  it.each([
    ["Où louer une salle ?", "equipements/10"],
    ["Location d'une salle municipale", "equipements/10"],
    ["louer un vélo près de la salle des fêtes", "mobilite/3"],
    ["Où sont les horodateurs ?", "mobilite/1"],
    ["horodateurs zones longue durée", "mobilite/12"],
    ["toilettes près du cimetière", "equipements/5"],
    ["toilettes pour personnes à mobilité réduite", "equipements/5"],
    ["Quel tarif réduit pour le musée ?", "equipements/6"],
  ])("« %s » → %s", (intent, expected) => {
    const [top] = runRecommendLayersForIntent(cfg, { intent, mode: "public" }).recommendations;
    expect(`${top?.serviceKey}/${top?.layerId}`).toBe(expected);
  });

  it("travaux futurs près d'un point : la réponse vide dit que la période n'est pas filtrée", async () => {
    const { restore } = installMockArcgisClient([{ match: "/query", body: { type: "FeatureCollection", features: [] } }]);
    try {
      const r = await runCitizenQuery(cfg, { query: "Des travaux sont-ils prévus ici ?", lat: LAT, lon: LON });
      expect(r.citizenAnswer).toContain("Aucun chantier en cours connu à cette distance");
      expect(r.citizenAnswer).toContain("La période demandée n'est pas filtrée");
    } finally {
      restore();
    }
  });
});
