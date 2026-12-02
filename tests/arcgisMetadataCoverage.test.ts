import { afterEach, expect, it } from "vitest";
import { setArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { runDescribeLayer } from "../src/tools/describeLayer.js";
import { resolveArcgisOutFields, validateRegistryFieldsAgainstArcGIS } from "../src/utils/arcgisFieldValidation.js";
import { sanitizeDeepObject } from "../src/utils/sanitizeArcgisMetadata.js";

const meta = {
  id: 5,
  name: "Couche de test",
  objectIdField: " OBJECTID ",
  capabilities: "Query",
  fields: [{ name: "OBJECTID", type: "esriFieldTypeOID" }, { name: "Label", nullable: true }],
  drawingInfo: { renderer: {} },
  metadata: [{ category: "test", attachments: [] }],
};

afterEach(() => setArcgisHttpClient(null));

it("diagnostique la dérive du schéma sans dupliquer les champs ArcGIS", () => {
  expect(validateRegistryFieldsAgainstArcGIS(["label", "LABEL", "absent"], meta)).toEqual({
    validFields: ["Label"], missingFields: ["absent"], ignoredFields: ["OBJECTID"],
    objectIdField: "OBJECTID", geometryType: null, supportsQuery: true,
  });
  expect(resolveArcgisOutFields(["label", "absent"], meta)).toEqual({
    arcgisFieldNames: ["OBJECTID", "Label"], missingRegistryFields: ["absent"],
  });
  expect(resolveArcgisOutFields(["label"], {})).toEqual({ arcgisFieldNames: ["label"], missingRegistryFields: [] });
});

it("filtre aussi les métadonnées supplémentaires de describe_layer", async () => {
  setArcgisHttpClient({ getJson: async () => meta });
  const layer = await runDescribeLayer(loadConfig(), "equipements", 5, "public", { includeRawMetadata: true });
  expect(layer.sanitizedLayerMetadata.sanitizedMetadataBundle).toEqual({
    id: 5, name: "Couche de test", objectIdField: " OBJECTID ", capabilities: "Query",
    metadata: [{ category: "test" }],
  });
});

it("borne la profondeur des métadonnées imbriquées", () => {
  const nested = Array.from({ length: 25 }).reduce<unknown>(value => [value], "terminaison");
  let sanitized = sanitizeDeepObject(nested);
  for (let depth = 0; depth < 25; depth++) sanitized = (sanitized as unknown[])[0];
  expect(sanitized).toBeNull();
});
