import { expect, it } from "vitest";
import { prepareLayerWhere, resolveLayerWhere } from "../src/utils/validation.js";

it.each([
  ["esriFieldTypeSmallInteger", 32_767, 32_768],
  ["esriFieldTypeInteger", -2_147_483_648, 0.5],
  ["esriFieldTypeBigInteger", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1],
  ["esriFieldTypeOID", 0, -1],
  ["esriFieldTypeSingle", 0.5, 1e40],
  ["esriFieldTypeDouble", 1e40, "1"],
  ["esriFieldTypeString", "A", 1],
] as const)("respecte le domaine du type %s", (type, good, bad) => {
  const compile = (value: string | number) => prepareLayerWhere({ filters: [{ field: "VALUE", op: "gte", value }] }, ["value"]);
  const metadata = { fields: [{ name: "Value", type }] };
  expect(resolveLayerWhere(compile(good), metadata)).toBe(`Value >= ${typeof good === "string" ? "'A'" : good}`);
  expect(() => resolveLayerWhere(compile(bad), metadata)).toThrow(/type ArcGIS/);
});

it.each([{}, { fields: [{ name: "Value" }] }, { fields: [{ name: "Value", type: "esriFieldTypeDate" }] }])(
  "refuse une métadonnée absente, indéterminée ou hors des types pris en charge", metadata => {
    const where = prepareLayerWhere({ filters: [{ field: "value", op: "eq", value: 1 }] }, ["value"]);
    expect(() => resolveLayerWhere(where, metadata)).toThrow(/type ArcGIS/);
  },
);
