import { expect, it } from "vitest";
import type { EsriLayerMetadata } from "../src/arcgis/types.js";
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

function compileTemporalFilter(type: string, value: string, reference: Partial<EsriLayerMetadata> = {}) {
  const where = prepareLayerWhere({ filters: [{ field: "value", op: "gte", value }] }, ["Value"]);
  return resolveLayerWhere(where, { ...reference, fields: [{ name: "Value", type: `esriFieldType${type}` }] });
}

it.each([
  ["DateOnly", "2024-02-29", "date '2024-02-29'"],
  ["TimeOnly", "23:59:59", "time '23:59:59'"],
  ["Date", "2026-02-28T14:30:00Z", "timestamp '2026-02-28 14:30:00'"],
  ["TimestampOffset", "2026-02-28T14:30:00.125+01:00", "timestamp '2026-02-28 14:30:00.125 +01:00'"],
  ["TimestampOffset", "2026-02-28T14:30:00Z", "timestamp '2026-02-28 14:30:00 +00:00'"],
])("compile un filtre temporel %s", (type, value, literal) => {
  expect(compileTemporalFilter(type, value)).toBe(`Value >= ${literal}`);
});

it.each([
  ["DateOnly", "2023-02-29"], ["DateOnly", "0000-01-01"], ["DateOnly", "2026-02-28T14:30:00Z"],
  ["TimeOnly", "24:00:00"], ["TimeOnly", "00:00:60"], ["TimeOnly", "14:30:00Z"],
  ["Date", "2026-02-28T14:30:00+01:00"], ["Date", "2026-02-28T14:30:00.125Z"],
  ["TimestampOffset", "2026-02-30T14:30:00Z"], ["TimestampOffset", "2026-02-28T14:30:00+14:30"],
  ["TimestampOffset", "2026-02-28T14:30:00.1234Z"], ["TimestampOffset", "2026-02-28T14:30:00"],
])("refuse une valeur temporelle %s hors domaine", (type, value) => {
  expect(() => compileTemporalFilter(type, value)).toThrow(/type ArcGIS/);
});

it("respecte le fuseau des dates ArcGIS historiques", () => {
  const date = "2026-02-28T14:30:00Z";
  expect(compileTemporalFilter("Date", date, { dateFieldsTimeReference: { timeZone: "UTC" } }))
    .toBe("Value >= timestamp '2026-02-28 14:30:00'");
  expect(() => compileTemporalFilter("Date", date, { dateFieldsTimeReference: { timeZone: "Europe/Paris" } }))
    .toThrow(/type ArcGIS/);
  expect(() => compileTemporalFilter("Date", date, { datesInUnknownTimeZone: true })).toThrow(/type ArcGIS/);
});
