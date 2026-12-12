import type { AppConfig } from "../config.js";
import { AppError } from "../utils/errors.js";
import { layerMetadataUrl, layerQueryUrl, serviceMetadataUrl } from "./urls.js";
import { getArcgisHttpClient } from "./httpClient.js";
import type {
  EsriLayerMetadata,
  EsriQueryResponse,
  EsriServiceMetadata,
  GeoJSONFeatureCollection,
} from "./types.js";

export type ParsedQueryResult = {
  features: { geometry: unknown; properties: Record<string, unknown> }[];
  rawExceeded?: boolean;
  formatUsed: "geojson" | "json";
};

/** Wrapper interne — délègue au client HTTP actif (réseau ou mock). */
async function arcgisGet(url: string, cfg: AppConfig): Promise<unknown> {
  return getArcgisHttpClient().getJson(url, cfg);
}

function reportsInvalidGeometry(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return /\binvalid (?:query |input )?geometry\b/i.test(text)
    || /\bgeometry(?: parameter)? (?:is )?(?:invalid|not valid)\b/i.test(text)
    || /\bg[ée]om[ée]trie (?:est )?(?:invalide|non valide)\b/i.test(text);
}

function assertNoArcgisError(body: unknown, context: string): void {
  if (body && typeof body === "object" && "error" in body) {
    const { code, message, details } = (body.error as EsriQueryResponse["error"]) ?? {};
    // ArcGIS peut signaler une géométrie invalide par un code 500 dans le JSON.
    // Ne conserver que le diagnostic, jamais le texte brut du portail.
    const invalidGeometry = context === "query" && code === 500 &&
      (reportsInvalidGeometry(message) || (Array.isArray(details) && details.some(reportsInvalidGeometry)));
    throw new AppError("ARCGIS_ERROR", "Erreur signalée par ArcGIS.", {
      details: {
        code: Number.isSafeInteger(code) ? code : undefined,
        context,
        ...(invalidGeometry && { invalidGeometry }),
      },
    });
  }
}

export async function getServiceMetadata(serviceKey: string, cfg: AppConfig, servicePath: string) {
  const url = serviceMetadataUrl(cfg.annecySigBaseUrl, servicePath);
  const body = await arcgisGet(url, cfg);
  assertNoArcgisError(body, `service ${serviceKey}`);
  return body as EsriServiceMetadata;
}

export async function getLayerMetadata(
  serviceKey: string,
  cfg: AppConfig,
  servicePath: string,
  layerId: number,
) {
  const url = layerMetadataUrl(cfg.annecySigBaseUrl, servicePath, layerId);
  const body = await arcgisGet(url, cfg);
  assertNoArcgisError(body, `layer ${serviceKey}/${layerId}`);
  return body as EsriLayerMetadata;
}

function parseQueryBody(body: unknown, format: "geojson" | "json"): ParsedQueryResult {
  assertNoArcgisError(body, "query");
  if (format === "geojson" && body && typeof body === "object") {
    const fc = body as GeoJSONFeatureCollection;
    if (fc.type === "FeatureCollection" && Array.isArray(fc.features)) {
      return {
        formatUsed: "geojson",
        features: fc.features.map(f => ({
          geometry: f.geometry,
          properties: f.properties ?? {},
        })),
      };
    }
  }
  const q = body as EsriQueryResponse;
  if (!Array.isArray(q?.features)) {
    throw new AppError("ARCGIS_ERROR", "Réponse de requête ArcGIS invalide.", { details: { context: "query" } });
  }
  return {
    formatUsed: "json",
    rawExceeded: q.exceededTransferLimit === true,
    features: q.features.map(f => ({
      geometry: f.geometry ?? null,
      properties: f.attributes ?? {},
    })),
  };
}

const formatRejectionCodes = new Set([400, 406, 415, 422]);

/** Seul un rejet de paramètres justifie de réessayer sans filtre spatial. */
export function isSpatialRejection(error: unknown): boolean {
  if (!(error instanceof AppError) || error.code !== "ARCGIS_ERROR") return false;
  const { status, code, invalidGeometry } = error.details ?? {};
  const rejection = status ?? code;
  if (rejection === 400 || rejection === 422) return true;
  return status === undefined && code === 500 && invalidGeometry === true;
}

function shouldRetryAsEsriJson(error: unknown): boolean {
  if (!(error instanceof AppError) || error.code !== "ARCGIS_ERROR") return false;
  const { status, code, context } = error.details ?? {};
  const rejection = status ?? code;
  return typeof rejection === "number" ? formatRejectionCodes.has(rejection) : context === "query";
}

export type QueryLayerParams = {
  serviceKey: string;
  layerId: number;
  servicePath: string;
  where: string;
  outFields: string;
  returnGeometry: boolean;
  outSR: number;
  limit: number;
  offset?: number;
  geometry?: string;
  geometryType?: string;
  inSR?: number;
  spatialRel?: string;
  distance?: number;
  units?: string;
};

export async function queryLayerRequest(params: QueryLayerParams, cfg: AppConfig): Promise<ParsedQueryResult> {
  const baseParams: Record<string, string | number | boolean | undefined> = {
    where: params.where,
    outFields: params.outFields,
    returnGeometry: params.returnGeometry,
    outSR: params.outSR,
    resultRecordCount: params.limit,
    resultOffset: params.offset,
    geometry: params.geometry,
    geometryType: params.geometryType,
    inSR: params.inSR,
    spatialRel: params.spatialRel,
    distance: params.distance,
    units: params.units,
  };
  const tryGeojson = layerQueryUrl(
    cfg.annecySigBaseUrl,
    params.servicePath,
    params.layerId,
    baseParams,
    "geojson",
  );
  try {
    const body = await arcgisGet(tryGeojson, cfg);
    return parseQueryBody(body, "geojson");
  } catch (error) {
    cfg.requestSignal?.throwIfAborted();
    if (!shouldRetryAsEsriJson(error)) throw error;
    const fallbackUrl = layerQueryUrl(
      cfg.annecySigBaseUrl,
      params.servicePath,
      params.layerId,
      baseParams,
      "json",
    );
    const bodyJson = await arcgisGet(fallbackUrl, cfg);
    return parseQueryBody(bodyJson, "json");
  }
}

export async function countLayerRequest(
  cfg: AppConfig,
  servicePath: string,
  layerId: number,
  where: string,
): Promise<number> {
  const params: Record<string, string | number | boolean | undefined> = {
    where,
    returnCountOnly: true,
    returnGeometry: false,
  };
  const url = layerQueryUrl(cfg.annecySigBaseUrl, servicePath, layerId, params, "json");
  const body = (await arcgisGet(url, cfg)) as { count?: number } | null;
  assertNoArcgisError(body, "count");
  if (typeof body?.count !== "number") {
    throw new AppError("ARCGIS_ERROR", "Réponse count ArcGIS invalide.", {});
  }
  return body.count;
}

export async function getSampleFeatures(
  cfg: AppConfig,
  servicePath: string,
  layerId: number,
  limit: number,
  outFields: string,
) {
  return queryLayerRequest(
    {
      serviceKey: "sample",
      layerId,
      servicePath,
      where: "1=1",
      outFields,
      returnGeometry: true,
      outSR: 4326,
      limit,
    },
    cfg,
  );
}
