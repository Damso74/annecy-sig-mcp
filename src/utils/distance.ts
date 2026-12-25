const R = 6371000;

function toRad(d: number): number {
  return (d * Math.PI) / 180;
}

/** Distance sphérique en mètres entre deux points WGS84. */
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

type XY = [number, number];

function isPosition(c: unknown): c is number[] {
  return Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]);
}

/** Listes de positions d'une géométrie GeoJSON ou Esri, avec leur nature. */
function geometryPaths(geometry: unknown): { kind: "points" | "lines" | "polygon"; paths: number[][][] }[] {
  if (!geometry || typeof geometry !== "object") return [];
  const g = geometry as Record<string, unknown>;
  const toPaths = (value: unknown): number[][][] =>
    Array.isArray(value) ? value.map(path => (Array.isArray(path) ? path.filter(isPosition) : [])) : [];
  switch (g.type) {
    case "Point": return [{ kind: "points", paths: toPaths([[g.coordinates]]) }];
    case "MultiPoint": return [{ kind: "points", paths: toPaths([g.coordinates]) }];
    case "LineString": return [{ kind: "lines", paths: toPaths([g.coordinates]) }];
    case "MultiLineString": return [{ kind: "lines", paths: toPaths(g.coordinates) }];
    case "Polygon": return [{ kind: "polygon", paths: toPaths(g.coordinates) }];
    case "MultiPolygon":
      return Array.isArray(g.coordinates)
        ? g.coordinates.map(rings => ({ kind: "polygon" as const, paths: toPaths(rings) }))
        : [];
  }
  if (Array.isArray(g.rings)) return [{ kind: "polygon", paths: toPaths(g.rings) }];
  if (Array.isArray(g.paths)) return [{ kind: "lines", paths: toPaths(g.paths) }];
  if (Array.isArray(g.points)) return [{ kind: "points", paths: toPaths([g.points]) }];
  return [{ kind: "points", paths: toPaths([[[g.x, g.y]]]) }];
}

/** Distance de l'origine au segment [a, b], dans un plan en mètres. */
function originToSegment([ax, ay]: XY, [bx, by]: XY): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** Règle pair-impair sur tous les anneaux : un trou est donc hors du polygone. */
function originInRings(rings: XY[][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i]!;
      const [xj, yj] = ring[j]!;
      if (yi > 0 !== yj > 0 && ((xj - xi) * -yi) / (yj - yi) + xi > 0) inside = !inside;
    }
  }
  return inside;
}

/**
 * Distance en mètres entre un point WGS84 et la partie la plus proche d'une
 * géométrie GeoJSON ou Esri (0 à l'intérieur d'un polygone), ou `null` si la
 * géométrie est inexploitable. Les segments sont mesurés dans un plan local
 * centré sur le point, précis à l'échelle de la commune.
 */
export function distanceToGeometryMeters(lat: number, lon: number, geometry: unknown): number | null {
  const cosLat = Math.cos(toRad(lat));
  const project = (c: number[]): XY => [toRad(c[0]! - lon) * cosLat * R, toRad(c[1]! - lat) * R];
  let best = Infinity;
  for (const { kind, paths } of geometryPaths(geometry)) {
    if (kind === "points") {
      for (const c of paths.flat()) best = Math.min(best, haversineMeters(lat, lon, c[1]!, c[0]!));
      continue;
    }
    const projected = paths.map(path => path.map(project));
    if (kind === "polygon" && originInRings(projected)) return 0;
    for (const path of projected) {
      path.forEach((c, i) => {
        best = Math.min(best, originToSegment(path[Math.max(0, i - 1)]!, c));
      });
    }
  }
  return Number.isFinite(best) ? best : null;
}
