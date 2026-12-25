import type { AppConfig } from "../config.js";
import { getLayerEntry } from "../registry.js";
import type { LayerRegistryEntry, VisibilityMode } from "../registry.js";
import { getLayerMetadata, isSpatialRejection, queryLayerRequest } from "../arcgis/client.js";
import { endsBeforeStart, timestampMsToIsoString } from "../utils/dates.js";
import { geometryIsNullOrEmpty } from "../utils/geometry.js";
import { distanceToGeometryMeters } from "../utils/distance.js";
import { PARTIAL_RESULTS_WARNING } from "../utils/partialResults.js";
import {
  prepareLayerWhere,
  resolveLayerWhere,
  type LayerWhereInput,
  getEffectiveFields,
  parseLimit,
  parseOffset,
  validateOutFields,
  validateServiceLayer,
} from "../utils/validation.js";
import { sanitizePublicProperties, stripDangerousKeys } from "../utils/sanitize.js";
import { lowerPropertyKeys } from "../utils/properties.js";
import { resolveArcgisOutFields } from "../utils/arcgisFieldValidation.js";
import { withToolTracing } from "../runtime/logger.js";

function pickId(props: Record<string, unknown>): number | string | null {
  const v = props.objectid ?? props.OBJECTID;
  if (typeof v === "number" || typeof v === "string") return v;
  return null;
}

function cleanProps(
  props: Record<string, unknown>,
  entry: LayerRegistryEntry,
  mode: VisibilityMode,
): Record<string, unknown> {
  const lower = lowerPropertyKeys(props);
  const allowed = getEffectiveFields(entry, mode);
  const allowedLc = new Set([...allowed].map(s => s.toLowerCase()));
  const aligned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(lower)) {
    if (allowedLc.has(k)) aligned[k] = v;
  }
  if (mode === "public") {
    return sanitizePublicProperties(aligned, allowedLc);
  }
  return stripDangerousKeys(aligned);
}

export function normalizeEquipementFeatureStable(
  props: Record<string, unknown>,
  mode: VisibilityMode,
  layerName: string,
  geometry: unknown,
  entry: LayerRegistryEntry,
): Record<string, unknown> {
  // ArcGIS peut renvoyer plus que les outFields demandés. Filtrer avant
  // de choisir un libellé, notamment « titre » réservé à la DSI en couche 0.
  const p = mode === "public" ? cleanProps(props, entry, mode) : lowerPropertyKeys(props);
  const id = pickId(p);
  const name =
    (p.denomination as string) ||
    (p.nom as string) ||
    (p.titre as string) ||
    (id !== null ? `${layerName} #${id}` : layerName);
  const base: Record<string, unknown> = {
    id,
    name,
    address: p.adresse ?? null,
    commune: p.commune ?? null,
    category: p.categorie ?? null,
    subCategory: p.sous_categorie ?? null,
    open: p.ouvert ?? null,
    pmr: p.pmr ?? null,
    hours: p.horaire ?? p.horaires ?? null,
    phone: p.telephone ?? null,
    accessibility: p.accessibilite ?? null,
    geometry,
  };
  if (mode === "internal") {
    base.rawPropertiesInternal = cleanProps(props, entry, mode);
  }
  return base;
}

export function normalizeMobiliteFeature(
  props: Record<string, unknown>,
  geometry: unknown,
): Record<string, unknown> {
  const p = lowerPropertyKeys(props);
  const id = pickId(p);
  const name =
    (p.denomination as string) ||
    (p.nom as string) ||
    (p.titre as string) ||
    (p.site as string) ||
    (id !== null ? `Mobilité #${id}` : "Mobilité");
  return {
    id,
    name,
    address: p.adresse ?? null,
    category: p.categorie ?? null,
    subCategory: p.sous_categorie ?? null,
    description: p.description ?? null,
    geometry,
  };
}

export type WorkQualityFlags = {
  missingGeometry?: boolean;
  missingAddress?: boolean;
  missingTitle?: boolean;
  invalidDateOrder?: boolean;
  emptyNumeroArrete?: boolean;
  suspiciousSpelling?: boolean;
};

export function buildWorkQualityFlags(
  row: Record<string, unknown>,
  geometry?: unknown,
  geometryRequested = true,
): WorkQualityFlags {
  const p = lowerPropertyKeys(row);
  const flags: WorkQualityFlags = {};
  if (geometryRequested && geometryIsNullOrEmpty(geometry)) flags.missingGeometry = true;
  if (!p.adresse || String(p.adresse).trim() === "") flags.missingAddress = true;
  if (!p.titre || String(p.titre).trim() === "") flags.missingTitle = true;
  if (endsBeforeStart(p.ac_date_debut, p.ac_date_fin)) flags.invalidDateOrder = true;
  if (!p.ac_num || String(p.ac_num).trim() === "") flags.emptyNumeroArrete = true;
  const t = JSON.stringify(p).toUpperCase();
  if (t.includes("PERMANEENT") || t.includes("PERMANENET")) flags.suspiciousSpelling = true;
  return flags;
}

export function normalizeTravauxFeature(
  props: Record<string, unknown>,
  geometry: unknown,
  includeAttachmentUrl: boolean,
  geometryRequested = true,
): Record<string, unknown> {
  const p = lowerPropertyKeys(props);
  const d1 = timestampMsToIsoString(p.ac_date_debut);
  const d2 = timestampMsToIsoString(p.ac_date_fin);
  const flags = buildWorkQualityFlags(p, geometry, geometryRequested);
  const out: Record<string, unknown> = {
    id: pickId(p),
    numero_arrete: p.ac_num ?? null,
    date_debut_iso: d1.value,
    date_fin_iso: d2.value,
    statut_interne: p.controle_resultat ?? null,
    titre: p.titre ?? null,
    adresse: p.adresse ?? null,
    commune_deleguee: p.commune_deleguee ?? null,
    description: p.description ?? null,
    geometry,
    qualityFlags: flags,
  };
  const w: string[] = [];
  if (d1.warning) w.push(d1.warning);
  if (d2.warning) w.push(d2.warning);
  if (w.length) out.dateWarnings = w;
  if (includeAttachmentUrl) {
    out.url_piece_jointe = p.url_pj ?? null;
  }
  return out;
}

function shapeFeature(
  entry: LayerRegistryEntry,
  mode: VisibilityMode,
  props: Record<string, unknown>,
  geometry: unknown,
  geometryRequested = true,
): Record<string, unknown> {
  if (entry.serviceKey === "equipements") {
    return normalizeEquipementFeatureStable(props, mode, entry.layerName, geometry, entry);
  }
  if (entry.serviceKey === "mobilite") {
    return normalizeMobiliteFeature(mode === "public" ? cleanProps(props, entry, mode) : props, geometry);
  }
  if (entry.serviceKey === "travaux") {
    return normalizeTravauxFeature(props, geometry, mode === "internal", geometryRequested);
  }
  return { ...cleanProps(props, entry, mode), geometry };
}

export async function runQueryLayer(
  cfg: AppConfig,
  input: {
    serviceKey: string;
    layerId: number;
    outFields?: string[];
    limit?: number;
    offset?: number;
    returnGeometry?: boolean;
    mode: VisibilityMode;
  } & LayerWhereInput,
) {
  return withToolTracing(
    "query_layer",
    { serviceKey: input.serviceKey, layerId: input.layerId, mode: input.mode },
    () => runQueryLayerInner(cfg, input),
  );
}

async function runQueryLayerInner(
  cfg: AppConfig,
  input: {
    serviceKey: string;
    layerId: number;
    outFields?: string[];
    limit?: number;
    offset?: number;
    returnGeometry?: boolean;
    mode: VisibilityMode;
  } & LayerWhereInput,
) {
  validateServiceLayer(input.serviceKey, input.layerId, input.mode);
  const entry = getLayerEntry(input.serviceKey, input.layerId)!;
  const preparedWhere = prepareLayerWhere(input, entry.publicFields);
  const limit = parseLimit(input.limit ?? cfg.defaultResultLimit, cfg.defaultResultLimit, cfg.maxResultLimit);
  const offset = parseOffset(input.offset);
  const returnGeometry = input.returnGeometry !== false;
  const allowed = getEffectiveFields(entry, input.mode);
  const outFieldsList = validateOutFields(input.outFields, allowed);
  const requestedList = outFieldsList?.length ? outFieldsList : [...allowed];

  const warnings: string[] = [];
  const meta = await getLayerMetadata(input.serviceKey, cfg, entry.servicePath, input.layerId);
  const where = resolveLayerWhere(preparedWhere, meta);
  const { arcgisFieldNames, missingRegistryFields } = resolveArcgisOutFields(requestedList, meta);
  if (missingRegistryFields.length) {
    const sample = missingRegistryFields.slice(0, 12).join(", ");
    const more = missingRegistryFields.length > 12 ? "…" : "";
    warnings.push(
      `Champs du registre absents sur la couche ArcGIS (non inclus dans outFields) : ${sample}${more}`,
    );
  }
  const outFields = arcgisFieldNames.join(",");

  const parsed = await queryLayerRequest(
    {
      serviceKey: input.serviceKey,
      layerId: input.layerId,
      servicePath: entry.servicePath,
      where,
      outFields,
      returnGeometry,
      outSR: 4326,
      limit,
      offset,
    },
    cfg,
  );

  if (parsed.rawExceeded) warnings.push("La limite de transfert ArcGIS peut avoir été atteinte.");
  if (parsed.formatUsed === "json") {
    warnings.push("GeoJSON indisponible ou incomplet : réponse Esri JSON normalisée côté serveur.");
  }

  let anyNullGeometry = false;
  // Ne pas dépendre du respect de resultRecordCount par le portail.
  const features = parsed.features.slice(0, limit).map(f => {
    if (returnGeometry && geometryIsNullOrEmpty(f.geometry)) anyNullGeometry = true;
    return shapeFeature(entry, input.mode, f.properties, f.geometry, returnGeometry);
  });
  if (anyNullGeometry) {
    warnings.push("Au moins une entité sans géométrie utile (geometry null ou vide).");
  }

  return {
    features,
    countReturned: features.length,
    limit,
    offset: offset ?? 0,
    warnings: [...new Set(warnings)],
    source: {
      type: "annecy_sig_mcp",
      arcgisPath: `${entry.servicePath}/${entry.layerId}`,
      formatUsed: parsed.formatUsed,
    },
  };
}

export async function runSearchNearby(
  cfg: AppConfig,
  input: {
    serviceKey: string;
    layerId: number;
    lat: number;
    lon: number;
    radiusMeters: number;
    limit?: number;
    mode: VisibilityMode;
  } & LayerWhereInput,
) {
  return withToolTracing(
    "search_nearby",
    { serviceKey: input.serviceKey, layerId: input.layerId, mode: input.mode },
    () => runSearchNearbyInner(cfg, input),
  );
}

async function runSearchNearbyInner(
  cfg: AppConfig,
  input: {
    serviceKey: string;
    layerId: number;
    lat: number;
    lon: number;
    radiusMeters: number;
    limit?: number;
    mode: VisibilityMode;
  } & LayerWhereInput,
) {
  validateServiceLayer(input.serviceKey, input.layerId, input.mode);
  const entry = getLayerEntry(input.serviceKey, input.layerId)!;
  const preparedWhere = prepareLayerWhere(input, entry.publicFields);
  const poolLimit = Math.min(cfg.maxResultLimit, Math.max(input.limit ?? cfg.defaultResultLimit, 500));
  const requestedList = [...getEffectiveFields(entry, input.mode)];
  const meta = await getLayerMetadata(input.serviceKey, cfg, entry.servicePath, input.layerId);
  const where = resolveLayerWhere(preparedWhere, meta);
  const { arcgisFieldNames, missingRegistryFields } = resolveArcgisOutFields(requestedList, meta);
  const outFields = arcgisFieldNames.join(",");

  const warnings: string[] = [];
  if (missingRegistryFields.length) {
    const sample = missingRegistryFields.slice(0, 12).join(", ");
    const more = missingRegistryFields.length > 12 ? "…" : "";
    warnings.push(
      `Champs du registre absents sur la couche ArcGIS (non inclus dans outFields) : ${sample}${more}`,
    );
  }

  let spatialServerFilterUsed = true;
  let fallbackReason: string | undefined;
  let parsed: Awaited<ReturnType<typeof queryLayerRequest>>;
  try {
    parsed = await queryLayerRequest(
      {
        serviceKey: input.serviceKey,
        layerId: input.layerId,
        servicePath: entry.servicePath,
        where,
        outFields,
        returnGeometry: true,
        outSR: 4326,
        limit: poolLimit,
        geometry: `${input.lon},${input.lat}`,
        geometryType: "esriGeometryPoint",
        inSR: 4326,
        spatialRel: "esriSpatialRelIntersects",
        distance: input.radiusMeters,
        units: "esriSRUnit_Meter",
      },
      cfg,
    );
  } catch (e: unknown) {
    cfg.requestSignal?.throwIfAborted();
    if (!isSpatialRejection(e)) throw e;
    spatialServerFilterUsed = false;
    fallbackReason = e instanceof Error ? e.message : String(e);
    parsed = await queryLayerRequest(
      {
        serviceKey: input.serviceKey,
        layerId: input.layerId,
        servicePath: entry.servicePath,
        where,
        outFields,
        returnGeometry: true,
        outSR: 4326,
        limit: poolLimit,
      },
      cfg,
    );
  }

  if (spatialServerFilterUsed) {
    warnings.push("Filtre spatial serveur ArcGIS appliqué avant le tri Haversine local.");
  } else {
    warnings.push(
      `Filtre spatial serveur indisponible (${fallbackReason ?? "erreur"}). Fallback : requête large + filtre Haversine côté MCP.`,
    );
  }

  const withDist: { feature: Record<string, unknown>; distanceMeters: number }[] = [];
  let unlocated = false;
  for (const f of parsed.features) {
    // Partie la plus proche, pas le centre : une zone de stationnement peut
    // commencer devant l'usager et être centrée hors du rayon.
    const d = distanceToGeometryMeters(input.lat, input.lon, f.geometry);
    if (d === null) {
      unlocated = true;
      warnings.push("Entité ignorée pour la distance : géométrie non exploitable.");
      continue;
    }
    if (d <= input.radiusMeters) {
      withDist.push({
        feature: { ...shapeFeature(entry, input.mode, f.properties, f.geometry), distanceMeters: d },
        distanceMeters: d,
      });
    }
  }
  withDist.sort((a, b) => a.distanceMeters - b.distanceMeters);
  const limit = parseLimit(input.limit ?? cfg.defaultResultLimit, cfg.defaultResultLimit, cfg.maxResultLimit);
  const sliced = withDist.slice(0, limit).map(x => x.feature);
  if (parsed.rawExceeded || parsed.features.length >= poolLimit || withDist.length > limit || unlocated) {
    warnings.push(PARTIAL_RESULTS_WARNING);
  }

  return {
    features: sliced,
    countReturned: sliced.length,
    radiusMeters: input.radiusMeters,
    poolScanned: parsed.features.length,
    spatialServerFilterUsed,
    fallbackReason,
    warnings: [...new Set(warnings)],
    source: {
      type: spatialServerFilterUsed ? "annecy_sig_mcp_arcgis_spatial_filter" : "annecy_sig_mcp_arcgis_query_haversine_fallback",
      path: `${entry.servicePath}/${entry.layerId}`,
    },
  };
}
