import { getLayerEntry } from "../../src/registry.js";
import { countMatcher, metaMatcher, queryMatcher, type FixtureMatcher } from "./mockArcgisClient.js";

const equipment = getLayerEntry("equipements", 5)!;
const works = getLayerEntry("travaux", 3)!;

function layerMetadata(entry: typeof equipment) {
  return {
    geometryType: entry.geometryType,
    objectIdField: "OBJECTID",
    capabilities: "Query",
    fields: [...new Set(["OBJECTID", ...entry.publicFields, ...entry.internalFields].map(name => name.toUpperCase()))]
      .map(name => ({ name, type: name === "OBJECTID" ? "esriFieldTypeOID" : "esriFieldTypeString" })),
  };
}

export const worksQuery = queryMatcher(works.servicePath, works.layerId);
export const citizenEquipment = { label: "WC fictifs de proximité", address: "Secteur d’essai, Commune fictive" };

export function workflowFixtures(): FixtureMatcher[] {
  return [
    { match: metaMatcher(equipment.servicePath, equipment.layerId), body: layerMetadata(equipment) },
    { match: queryMatcher(equipment.servicePath, equipment.layerId), body: {
      type: "FeatureCollection",
      features: [
        { type: "Feature", geometry: { type: "Point", coordinates: [0.004, 0] }, properties: { OBJECTID: 2, DENOMINATION: "WC fictifs éloignés" } },
        { type: "Feature", geometry: { type: "Point", coordinates: [0.001, 0] }, properties: { OBJECTID: 1,
          DENOMINATION: citizenEquipment.label, ADRESSE: "Secteur d’essai", COMMUNE: "Commune fictive" } },
      ],
    } },
    { match: metaMatcher(works.servicePath, works.layerId), body: layerMetadata(works) },
    { match: countMatcher(works.servicePath, works.layerId), body: { count: 1 } },
    { match: worksQuery, body: {
      type: "FeatureCollection",
      features: [{ type: "Feature", geometry: { type: "Point", coordinates: [0.001, 0] }, properties: {
        OBJECTID: 703, TITRE: "Réfection fictive", ADRESSE: "Secteur fictif", COMMUNE_DELEGUEE: "Commune fictive",
        CONTROLE_RESULTAT: "En cours", AC_DATE_DEBUT: Date.UTC(2025, 0, 1), AC_DATE_FIN: Date.UTC(2030, 0, 1),
        AC_NUM: "DOSSIER-FICTIF-1", URL_PJ: "https://example.test/annexe.pdf",
      } }],
    } },
  ];
}
