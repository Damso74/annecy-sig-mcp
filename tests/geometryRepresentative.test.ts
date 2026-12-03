import { expect, it } from "vitest";
import { geometryIsNullOrEmpty, representativeLatLon } from "../src/utils/geometry.js";

const ring = [[0, 0], [4, 2], [2, 4], [NaN, 0], [1]];

it.each([
  [{ type: "MultiPoint", coordinates: [[2, 4], [6, 8]] }, { lon: 2, lat: 4 }],
  [{ type: "LineString", coordinates: [[0, 0], [2, 4], [6, 8]] }, { lon: 2, lat: 4 }],
  [{ type: "Polygon", coordinates: [ring] }, { lon: 2, lat: 2 }],
  [{ type: "MultiPolygon", coordinates: [[ring]] }, { lon: 2, lat: 2 }],
  [{ x: 2, y: 4 }, { lon: 2, lat: 4 }],
  [{ type: "MultiPoint", coordinates: [[NaN, 4]] }, null],
  [{ type: "LineString", coordinates: [[0]] }, null],
  [{ type: "Polygon", coordinates: [[]] }, null],
  [{ type: "Polygon", coordinates: [[[NaN, NaN]]] }, null],
  [{ x: Infinity, y: 4 }, null],
] as const)("extrait le représentant de la géométrie %j", (geometry, expected) => {
  expect(representativeLatLon(geometry)).toEqual(expected);
});

it("gère les valeurs non géométriques et les points incomplets", () => {
  expect(geometryIsNullOrEmpty("hors format")).toBe(true);
  expect(geometryIsNullOrEmpty({ type: "Point", coordinates: [0] })).toBe(true);
  expect(geometryIsNullOrEmpty({ type: "Point", coordinates: [0, 0] })).toBe(false);
});
