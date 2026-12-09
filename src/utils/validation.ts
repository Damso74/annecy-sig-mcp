import { z } from "zod/v3";
import { AppError } from "./errors.js";
import type { AppConfig } from "../config.js";
import type { EsriLayerMetadata } from "../arcgis/types.js";
import { getLayerEntry, isServiceKeyAllowed, listLayerEntriesForService } from "../registry.js";

export const modeSchema = z.enum(["public", "internal"]);

const comparison = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" } as const;
const fieldNamePattern = /^[a-z_]\w*$/i;
export const layerFiltersSchema = z.array(z.object({
  field: z.string().regex(fieldNamePattern).max(64),
  op: z.enum(["eq", "ne", "lt", "lte", "gt", "gte"]),
  // eslint-disable-next-line no-control-regex -- Rejet volontaire des caractères de contrôle dans les filtres publics.
  value: z.union([z.number().finite(), z.string().max(80).regex(/^[^\\\x00-\x1f\x7f]*$/u)]),
}).strict()).max(5);

export type LayerWhereInput = { where?: string; filters?: z.infer<typeof layerFiltersSchema> };
type PreparedLayerWhere = string | NonNullable<LayerWhereInput["filters"]>;

export function prepareLayerWhere(input: LayerWhereInput, publicFields: readonly string[]): PreparedLayerWhere {
  if (!input.filters?.length) {
    const where = (input.filters ? "1=1" : input.where ?? "1=1").trim();
    assertSafeWhere(where);
    return where;
  }
  return input.filters.map(filter => {
    const canonical = publicFields.find(name => name.toLowerCase() === filter.field.toLowerCase());
    if (!canonical || !fieldNamePattern.test(canonical)) {
      throw new AppError("VALIDATION_ERROR", "Champ de filtre absent des champs publics de la couche.");
    }
    return { ...filter, field: canonical };
  });
}

function valueMatchesNumberField(type: string | undefined, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  switch (type) {
    case "esriFieldTypeDouble": return true;
    case "esriFieldTypeSingle": return Number.isFinite(Math.fround(value));
    case "esriFieldTypeSmallInteger": return Number.isInteger(value) && value >= -32_768 && value <= 32_767;
    case "esriFieldTypeInteger": return Number.isInteger(value) && value >= -2_147_483_648 && value <= 2_147_483_647;
    case "esriFieldTypeBigInteger": return Number.isSafeInteger(value);
    case "esriFieldTypeOID": return Number.isSafeInteger(value) && value >= 0;
    default: return false;
  }
}

const calendarDate = /^\d{4}-\d{2}-\d{2}$/;
const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const offsetTimestamp = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/;

function isCalendarDate(value: string): boolean {
  return calendarDate.test(value) && !value.startsWith("0000") &&
    new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value;
}

function filterLiteral(type: string | undefined, value: string | number, metadata: EsriLayerMetadata): string | undefined {
  if (typeof value === "number") return valueMatchesNumberField(type, value) ? String(value) : undefined;
  if (type === "esriFieldTypeString") return `'${value.replace(/'/g, "''")}'`;
  if (type === "esriFieldTypeDateOnly" && isCalendarDate(value)) return `date '${value}'`;
  if (type === "esriFieldTypeTimeOnly" && clockTime.test(value)) return `time '${value}'`;
  if (type !== "esriFieldTypeDate" && type !== "esriFieldTypeTimestampOffset") return undefined;

  const [, date, time, fraction, offset] = offsetTimestamp.exec(value) ?? [];
  if (!date || !time || !isCalendarDate(date) || !clockTime.test(time)) return undefined;
  if (type === "esriFieldTypeTimestampOffset") {
    return `timestamp '${date} ${time}${fraction ?? ""} ${offset === "Z" ? "+00:00" : offset}'`;
  }
  // ArcGIS interprète les dates historiques dans le fuseau défini par la couche.
  const reference = metadata.dateFieldsTimeReference;
  if (offset !== "Z" || fraction || metadata.datesInUnknownTimeZone) return undefined;
  if (reference != null && (typeof reference.timeZone !== "string" || reference.timeZone.toUpperCase() !== "UTC")) {
    return undefined;
  }
  return `timestamp '${date} ${time}'`;
}

export function resolveLayerWhere(prepared: PreparedLayerWhere, metadata: EsriLayerMetadata): string {
  if (typeof prepared === "string") return prepared;
  const fields = Array.isArray(metadata?.fields) ? metadata.fields : [];
  return prepared.map(({ field, op, value }) => {
    const actual = fields.find(candidate => typeof candidate?.name === "string" &&
      candidate.name.toLowerCase() === field.toLowerCase());
    const literal = actual && filterLiteral(actual.type, value, metadata);
    if (!actual || !fieldNamePattern.test(actual.name) || literal === undefined) {
      throw new AppError("VALIDATION_ERROR", "Valeur incompatible avec le type ArcGIS du champ de filtre.");
    }
    return `${actual.name} ${comparison[op]} ${literal}`;
  }).join(" AND ");
}

const DANGEROUS_WHERE = /(;|\bDROP\b|\bDELETE\b|\bUPDATE\b|\bINSERT\b|\bALTER\b|\btoken\b|\bpassword\b)/i;

export function assertSafeWhere(where: string): void {
  if (where.length > 500) {
    throw new AppError("VALIDATION_ERROR", "Clause WHERE trop longue (max 500 caractères).", {
      hint: "Réduire le filtre ou découper la requête.",
    });
  }
  if (DANGEROUS_WHERE.test(where)) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Clause WHERE refusée : motif ou mot-clé non autorisé.",
      { details: { pattern: "interdit" }, hint: "Éviter ; DROP DELETE UPDATE INSERT ALTER token password." },
    );
  }
}

export function parseLimit(raw: unknown, fallback: number, maxResultLimit: number): number {
  const n = raw === undefined || raw === null ? fallback : Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    throw new AppError("VALIDATION_ERROR", "limit doit être un entier ≥ 1.", {});
  }
  if (n > maxResultLimit) {
    throw new AppError(
      "VALIDATION_ERROR",
      `limit ne peut pas dépasser MAX_RESULT_LIMIT (${maxResultLimit}).`,
      { hint: "Utiliser l'outil de comptage côté ArcGIS (count) ou réduire la pagination." },
    );
  }
  return Math.floor(n);
}

export function parseOffset(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new AppError("VALIDATION_ERROR", "offset doit être un entier ≥ 0.", {});
  }
  return Math.floor(n);
}

export function validateServiceLayer(
  serviceKey: string,
  layerId: number,
  mode: "public" | "internal",
): void {
  if (!isServiceKeyAllowed(serviceKey)) {
    throw new AppError("NOT_FOUND", `Service inconnu ou non autorisé : "${serviceKey}".`, {
      details: { serviceKey },
      hint: "Utiliser list_services pour les clés autorisées.",
    });
  }
  const entry = getLayerEntry(serviceKey, layerId);
  if (!entry) {
    const allowed = listLayerEntriesForService(serviceKey).map(e => e.layerId);
    throw new AppError("NOT_FOUND", `Couche ${layerId} non autorisée pour le service "${serviceKey}".`, {
      details: { serviceKey, layerId, allowedLayerIds: allowed },
    });
  }
  if (mode === "public" && entry.visibility === "internal") {
    throw new AppError(
      "FORBIDDEN",
      `La couche "${entry.layerName}" est réservée au mode internal.`,
      {
        details: { serviceKey, layerId },
        hint: "Passer mode=internal (données internes non destinées au grand public).",
      },
    );
  }
}

export function parseLatLon(lat: unknown, lon: unknown): { lat: number; lon: number } {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || la < -90 || la > 90) {
    throw new AppError("VALIDATION_ERROR", "lat invalide (attendu entre -90 et 90).", {});
  }
  if (!Number.isFinite(lo) || lo < -180 || lo > 180) {
    throw new AppError("VALIDATION_ERROR", "lon invalide (attendu entre -180 et 180).", {});
  }
  return { lat: la, lon: lo };
}

export function parseRadiusMeters(raw: unknown, fallback = 500, maxMeters = 5000): number {
  const n = raw === undefined || raw === null ? fallback : Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > maxMeters) {
    throw new AppError(
      "VALIDATION_ERROR",
      `radiusMeters doit être entre 1 et ${maxMeters} (plafond MAX_SEARCH_RADIUS_METERS).`,
      {},
    );
  }
  return n;
}

/** Parallélisation inventaire / rapports : défaut 3, plage 1–6. */
export function clampInventoryConcurrency(raw: unknown): number {
  const n = raw === undefined || raw === null ? 3 : Number(raw);
  if (!Number.isFinite(n)) {
    throw new AppError("VALIDATION_ERROR", "concurrency doit être un entier entre 1 et 6.", {});
  }
  const i = Math.floor(n);
  if (i < 1 || i > 6) {
    throw new AppError("VALIDATION_ERROR", "concurrency doit être entre 1 et 6.", {});
  }
  return i;
}

export function validateOutFields(
  outFields: string[] | undefined,
  allowed: Set<string>,
): string[] | undefined {
  if (!outFields || outFields.length === 0) return undefined;
  const mapLc = new Map<string, string>();
  for (const a of allowed) mapLc.set(a.toLowerCase(), a);
  const resolved: string[] = [];
  const bad: string[] = [];
  for (const f of outFields) {
    const canon = mapLc.get(f.toLowerCase());
    if (canon) resolved.push(canon);
    else bad.push(f);
  }
  if (bad.length) {
    throw new AppError("VALIDATION_ERROR", "outFields contient des champs non autorisés pour ce mode.", {
      details: { rejected: bad },
    });
  }
  return resolved;
}

export function clampSampleLimit(raw: unknown, fallback: number, max: number): number {
  return parseLimit(raw === undefined ? fallback : raw, fallback, max);
}

export function getEffectiveFields(
  entry: { publicFields: string[]; internalFields: string[] },
  mode: "public" | "internal",
): Set<string> {
  if (mode === "internal") {
    return new Set([...entry.publicFields, ...entry.internalFields]);
  }
  return new Set(entry.publicFields);
}

/** Vérifie la config max >= default (appel au démarrage). */
export function assertConfigLimits(cfg: AppConfig): void {
  if (cfg.defaultResultLimit > cfg.maxResultLimit) {
    throw new Error("DEFAULT_RESULT_LIMIT ne peut pas dépasser MAX_RESULT_LIMIT.");
  }
}
