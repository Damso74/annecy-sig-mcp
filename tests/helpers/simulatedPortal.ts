import type { FixtureMatcher } from "./mockArcgisClient.js";
import { LAYER_FIELDS_OVERRIDES } from "../../src/registry.fields.generated.js";

/**
 * Portail SIG simulé pour les questions d'habitants.
 *
 * Les noms de champs viennent du schéma ArcGIS réel enregistré dans
 * `registry.fields.generated.ts` ; les valeurs (lieux, adresses, dates) sont
 * fictives. Contrairement à une fixture figée, ce portail applique la clause
 * `where`, `outFields` et `resultRecordCount` : le test juge donc la réponse
 * rendue à l'habitant, et pas seulement l'URL appelée.
 *
 * Le filtre spatial n'est pas simulé : le serveur MCP recalcule la distance.
 */
export type SimulatedRow = Record<string, unknown> & { lon: number; lat: number };
export type SimulatedPortal = Record<string, SimulatedRow[]>;

const SERVICES: Record<string, string> = {
  EQUIPEMENTS: "equipements",
  MOBILITE: "mobilite",
  TRAVAUX: "travaux",
};

/** Évalue les seules clauses connues ; une clause nouvelle échoue clairement. */
function matchesWhere(row: SimulatedRow, where: string): boolean {
  return where.split(/\s+AND\s+/i).every(raw => {
    const clause = raw.replace(/^[\s(]+|[\s)]+$/g, "");
    if (clause === "1=1") return true;
    const m = /^(\w+)\s*(<=|>=|=|<|>)\s*(date\s+)?'((?:[^']|'')*)'$/i.exec(clause);
    if (!m) throw new Error(`Portail simulé : clause where non prise en charge « ${clause} ».`);
    const [, field, op, isDate, text] = m;
    const left = row[field!.toLowerCase()];
    const right = isDate ? Date.parse(`${text}T00:00:00Z`) : text!.replace(/''/g, "'");
    if (left === null || left === undefined) return false;
    if (op === "=") return left === right;
    const [a, b] = [Number(left), Number(right)];
    return op === "<=" ? a <= b : op === ">=" ? a >= b : op === "<" ? a < b : a > b;
  });
}

function layerFields(serviceKey: string, layerId: number): string[] {
  const f = LAYER_FIELDS_OVERRIDES[serviceKey]?.[layerId];
  if (!f) throw new Error(`Portail simulé : schéma absent pour ${serviceKey}/${layerId}.`);
  return [...f.publicFields, ...f.internalExtraFields];
}

function respond(url: string, portal: SimulatedPortal): unknown {
  const parsed = new URL(url);
  const m = /\/(EQUIPEMENTS|MOBILITE|TRAVAUX)\/MapServer\/(\d+)(\/query)?$/.exec(parsed.pathname);
  if (!m) throw new Error(`Portail simulé : URL non prise en charge ${url}`);
  const serviceKey = SERVICES[m[1]!]!;
  const layerId = Number(m[2]);
  const fields = layerFields(serviceKey, layerId);
  if (!m[3]) {
    return {
      id: layerId,
      capabilities: "Map,Query,Data",
      objectIdField: "objectid",
      fields: fields.map(name => ({ name, type: name === "objectid" ? "esriFieldTypeOID" : "esriFieldTypeString" })),
    };
  }
  const params = parsed.searchParams;
  const outFields = (params.get("outFields") ?? "").split(",").filter(name => fields.includes(name));
  const rows = (portal[`${serviceKey}/${layerId}`] ?? [])
    .filter(row => matchesWhere(row, params.get("where") ?? "1=1"))
    .slice(0, Number(params.get("resultRecordCount") ?? 1000));
  return {
    type: "FeatureCollection",
    features: rows.map(row => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [row.lon, row.lat] },
      properties: Object.fromEntries(outFields.map(name => [name, row[name] ?? null])),
    })),
  };
}

/** Un matcher unique : le corps est calculé à partir de l'URL demandée. */
export function simulatedPortalMatchers(portal: SimulatedPortal): FixtureMatcher[] {
  let lastUrl = "";
  return [
    {
      label: "portail simulé",
      match: url => {
        lastUrl = url;
        return true;
      },
      get body() {
        return respond(lastUrl, portal);
      },
    },
  ];
}
