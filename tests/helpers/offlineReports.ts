import { defaultRegistryMatchers, installMockArcgisClient, loadFixture, queryMatcher, type FixtureMatcher } from "./mockArcgisClient.js";

/**
 * Réponses ArcGIS enregistrées pour les rapports et l'inventaire, avec des
 * champs sensibles fictifs injectés : un rapport public ne doit jamais les
 * reprendre. Remplace les anciens tests « réseau optionnel »
 * (RUN_NETWORK_TESTS) qui interrogeaient le portail réel.
 */
const SENSITIVE_PROPS = {
  created_user: "AGENT_INTERNE_FICTIF",
  created_date: 1764000000000,
  last_edited_user: "AGENT_INTERNE_FICTIF",
  last_edited_date: 1764500000000,
  url_pj: "https://example.invalid/piece.pdf",
  url_piece_jointe: "https://example.invalid/annexe.pdf",
  token: "jeton-fictif",
  password: "mot-de-passe-fictif",
};

function wcWithSensitiveFields() {
  const fc = structuredClone(loadFixture("equipements-wc-query-geojson")) as {
    features: Array<{ properties: Record<string, unknown> }>;
  };
  for (const f of fc.features) Object.assign(f.properties, SENSITIVE_PROPS);
  return fc;
}

/** Requête d'échantillon (pas de comptage) sur une couche. */
function sampleQuery(servicePath: string, layerId: number): (url: string) => boolean {
  const isQuery = queryMatcher(servicePath, layerId);
  return url => isQuery(url) && !url.includes("returnCountOnly=true");
}

export function offlineReportMatchers(): FixtureMatcher[] {
  return [
    { match: sampleQuery("EQUIPEMENTS/MapServer", 5), body: wcWithSensitiveFields(), label: "wc-sensible" },
    { match: sampleQuery("TRAVAUX/MapServer", 3), fixture: "travaux-sensitive-query-esri", label: "travaux-sensible" },
    ...defaultRegistryMatchers(),
  ];
}

/** Exécute `fn` avec le client ArcGIS mock strict (aucun appel au portail). */
export async function withOfflineArcgis<T>(fn: () => Promise<T>): Promise<T> {
  const { client, restore } = installMockArcgisClient(offlineReportMatchers());
  try {
    const result = await fn();
    // Garde-fou : le test a bien rejoué des réponses enregistrées.
    if (client.callCount() === 0) throw new Error("withOfflineArcgis : aucun appel ArcGIS rejoué.");
    return result;
  } finally {
    restore();
  }
}
