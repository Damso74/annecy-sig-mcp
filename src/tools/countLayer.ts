import type { AppConfig } from "../config.js";
import { getLayerEntry } from "../registry.js";
import type { VisibilityMode } from "../registry.js";
import { countLayerRequest, getLayerMetadata } from "../arcgis/client.js";
import { prepareLayerWhere, resolveLayerWhere, validateServiceLayer, type LayerWhereInput } from "../utils/validation.js";

export async function runCountLayer(
  cfg: AppConfig,
  input: { serviceKey: string; layerId: number; mode: VisibilityMode } & LayerWhereInput,
) {
  validateServiceLayer(input.serviceKey, input.layerId, input.mode);
  const entry = getLayerEntry(input.serviceKey, input.layerId)!;
  const preparedWhere = prepareLayerWhere(input, entry.publicFields);
  const where = typeof preparedWhere === "string" ? preparedWhere : resolveLayerWhere(
    preparedWhere, await getLayerMetadata(input.serviceKey, cfg, entry.servicePath, input.layerId),
  );
  const count = await countLayerRequest(cfg, entry.servicePath, input.layerId, where);
  return {
    serviceKey: input.serviceKey,
    layerId: input.layerId,
    layerName: entry.layerName,
    where,
    count,
    source: {
      type: "arcgis_count_only",
      path: `${entry.servicePath}/${entry.layerId}`,
    },
  };
}
