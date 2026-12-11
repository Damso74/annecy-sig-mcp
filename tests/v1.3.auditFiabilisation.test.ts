import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { AppError } from "../src/utils/errors.js";
import {
  asksRealTimeInfo,
  CITIZEN_QUERY_MAX_LIMIT,
  runCitizenQuery,
} from "../src/tools/citizenQuery.js";
import { runRecommendLayersForIntent } from "../src/tools/recommendLayersForIntent.js";
import { runSearchNearby } from "../src/tools/queryLayer.js";
import { InMemoryRateLimitStore } from "../src/runtime/rateLimit.js";
import { handleHttpMcpRequest, MAX_TOOL_CALLS_PER_REQUEST } from "../src/runtime/httpHandler.js";
import { installMockArcgisClient, loadFixture, type FixtureMatcher } from "./helpers/mockArcgisClient.js";

/**
 * Audit de fiabilisation (V1.3) — tests hors réseau, réponses ArcGIS
 * enregistrées dans `tests/fixtures/arcgis/`. Tout appel non prévu échoue
 * (client mock strict), ce qui garantit l'absence de requête vers le portail.
 */

const cfg = loadConfig();
let restore: (() => void) | null = null;

function useArcgis(matchers: FixtureMatcher[]) {
  const installed = installMockArcgisClient(matchers);
  restore = installed.restore;
  return installed.client;
}

afterEach(() => {
  restore?.();
  restore = null;
});

/** Réponse WC publics enrichie de champs internes qui ne doivent jamais sortir en public. */
function wcWithInternalFields() {
  const fc = structuredClone(loadFixture("equipements-wc-query-geojson")) as {
    features: Array<{ properties: Record<string, unknown> }>;
  };
  for (const f of fc.features) {
    Object.assign(f.properties, {
      GLOBALID: "{11111111-2222-3333-4444-555555555555}",
      created_user: "agent.interne",
      last_edited_user: "agent.interne",
      token: "jeton-fictif",
    });
  }
  return fc;
}

const WC_MATCHERS: FixtureMatcher[] = [
  { match: "f=pjson", fixture: "equipements-wc-metadata", label: "wc-metadata" },
  { match: "/query", body: wcWithInternalFields(), label: "wc-query" },
];

describe("Routeur d'intention : mots outils et accents", () => {
  it.each([
    "Qui est le maire d'Annecy ?",
    "Quel temps fera-t-il demain ?",
    "Comment obtenir un passeport ?",
  ])("« %s » ne recommande aucune couche", q => {
    const r = runRecommendLayersForIntent(cfg, { intent: q, mode: "public" });
    expect(r.recommendations).toEqual([]);
  });

  it("un accent n'empêche plus le mot-clé métier (« électrique »)", () => {
    const r = runRecommendLayersForIntent(cfg, { intent: "recharger mon véhicule électrique", mode: "public" });
    expect(r.recommendations[0]).toMatchObject({ serviceKey: "mobilite", layerId: 9 });
  });

  it.each([
    ["où garer mon vélo", "mobilite/10"],
    ["stationnement vélo", "mobilite/10"],
    ["louer un vélo", "mobilite/3"],
    ["garer ma voiture", "mobilite/2"],
  ])("« %s » → %s en tête (pas de parking voiture pour un vélo)", (q, expected) => {
    const r = runRecommendLayersForIntent(cfg, { intent: q, mode: "public" });
    const keys = r.recommendations.map(x => `${x.serviceKey}/${x.layerId}`);
    expect(keys[0]).toBe(expected);
    if (q.includes("vélo")) expect(keys).not.toContain("mobilite/7");
  });

  it("« événement » ou « je veux » ne déclenchent plus le motif véhicule électrique", () => {
    for (const q of ["un événement ce week-end", "je veux aller au cinéma"]) {
      const r = runRecommendLayersForIntent(cfg, { intent: q, mode: "public" });
      expect(r.recommendations.map(x => `${x.serviceKey}/${x.layerId}`)).not.toContain("mobilite/9");
    }
  });
});

describe("citizen_query : pas d'invention", () => {
  it("pertinence trop faible (un seul mot commun) → out_of_scope sans appel ArcGIS", async () => {
    const client = useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: "les élections municipales" });
    expect(r.status).toBe("out_of_scope");
    expect(r.items).toEqual([]);
    expect(client.callCount()).toBe(0);
  });

  it("question hors SIG courante → out_of_scope, aucun appel ArcGIS", async () => {
    const client = useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: "Qui est le maire d'Annecy ?" });
    expect(r.status).toBe("out_of_scope");
    expect(r.citizenAnswer).toContain("canaux officiels");
    expect(client.callCount()).toBe(0);
  });

  it("répond depuis la réponse ArcGIS enregistrée, sans champ interne", async () => {
    const client = useArcgis(WC_MATCHERS);
    const r = await runCitizenQuery(cfg, { query: "Où sont les toilettes publiques ?" });
    expect(r.status).toBe("answered");
    expect(r.source.mode).toBe("public");
    expect(r.items.map(i => i.label)).toContain("WC Hôtel de Ville");
    const serialized = JSON.stringify(r).toLowerCase();
    for (const needle of ["globalid", "created_user", "last_edited_user", "jeton-fictif", "agent.interne", "objectid"]) {
      expect(serialized, needle).not.toContain(needle);
    }
    for (const url of client.calls()) {
      expect(new URL(url).hostname).toBe("portailsig.annecy.fr");
      expect(url).not.toMatch(/GLOBALID|created_user/i);
    }
  });

  it("borne la liste même si ArcGIS ignore le plafond et annonce le nombre rendu", async () => {
    useArcgis(WC_MATCHERS);
    const r = await runCitizenQuery(cfg, { query: "Où sont les toilettes publiques ?", limit: 2 });
    expect(r.items).toHaveLength(2);
    expect(r.citizenAnswer).toContain("Voici 2 élément(s)");
    expect(r.citizenAnswer).toContain("Liste partielle");
  });

  it("horaires demandés → avertissement temps réel explicite", async () => {
    useArcgis(WC_MATCHERS);
    const r = await runCitizenQuery(cfg, { query: "Quels sont les horaires des toilettes publiques ?" });
    expect(r.status).toBe("answered");
    expect(r.citizenAnswer).toContain("Je ne peux pas garantir les horaires");
    expect(asksRealTimeInfo("La piscine est-elle ouverte ?")).toBe(true);
    expect(asksRealTimeInfo("Où sont les écoles ?")).toBe(false);
  });

  it("erreur ArcGIS enregistrée → status error générique, sans détail du portail", async () => {
    useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata" },
      { match: "/query", fixture: "error-failed-query" },
    ]);
    const r = await runCitizenQuery(cfg, { query: "Où sont les toilettes publiques ?" });
    expect(r.status).toBe("error");
    expect(r.items).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("Failed to execute query");
  });

  it("plafonne limit avant l'appel ArcGIS", async () => {
    const client = useArcgis(WC_MATCHERS);
    const r = await runCitizenQuery(cfg, { query: "Où sont les toilettes publiques ?", limit: 10_000 });
    expect(r.recommendedArguments?.limit).toBe(CITIZEN_QUERY_MAX_LIMIT);
    expect(r.citizenAnswer).not.toContain("Liste partielle");
    const query = client.calls().find(u => u.includes("/query"))!;
    expect(Number(new URL(query).searchParams.get("resultRecordCount"))).toBe(CITIZEN_QUERY_MAX_LIMIT);
  });

  it("tronque une question démesurée sans planter", async () => {
    useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: `${"zzz ".repeat(50_000)}` });
    expect(r.query.length).toBeLessThanOrEqual(500);
    expect(r.status).toBe("out_of_scope");
  });
});

describe("citizen_query : validation de la localisation", () => {
  it("rayon au-delà de MAX_SEARCH_RADIUS_METERS → VALIDATION_ERROR, aucun appel ArcGIS", async () => {
    const client = useArcgis([]);
    await expect(
      runCitizenQuery(cfg, { query: "toilettes publiques près d'ici", lat: 45.9, lon: 6.12, radiusMeters: 1_000_000 }),
    ).rejects.toThrow(/radiusMeters/);
    expect(client.callCount()).toBe(0);
  });

  it("latitude hors bornes → VALIDATION_ERROR", async () => {
    useArcgis([]);
    await expect(runCitizenQuery(cfg, { query: "toilettes publiques", lat: 999, lon: 6.12 })).rejects.toThrow(/lat/);
  });

  it("coordonnées partielles → ignorées, demande de lieu", async () => {
    const client = useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques près de la gare", lat: 45.9 });
    expect(r.status).toBe("needs_location");
    expect(client.callCount()).toBe(0);
  });

  it("recherche de proximité bornée au rayon par défaut avec la fixture", async () => {
    const client = useArcgis(WC_MATCHERS);
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques près d'ici", lat: 45.8992, lon: 6.1289 });
    expect(r.status).toBe("answered");
    const query = client.calls().find(u => u.includes("/query"))!;
    expect(new URL(query).searchParams.get("distance")).toBe("1000");
    for (const item of r.items) expect(item.distance_m).toBeLessThanOrEqual(1000);
  });
});

describe("search_nearby : repli sans filtre spatial", () => {
  const nearby = { serviceKey: "equipements", layerId: 5, lat: 45.8992, lon: 6.1289, radiusMeters: 500, limit: 5, mode: "public" as const };

  it("timeout ArcGIS → propagé, pas de seconde requête large", async () => {
    const client = useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata" },
      { match: "/query", throwError: new AppError("ARCGIS_ERROR", "Timeout ArcGIS après 10000 ms.") },
    ]);
    await expect(runSearchNearby(cfg, nearby)).rejects.toThrow(/Timeout/);
    expect(client.calls().filter(u => u.includes("/query"))).toHaveLength(1);
  });

  it("HTTP 503 → propagé, pas de seconde requête large", async () => {
    const client = useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata" },
      { match: "/query", throwError: new AppError("ARCGIS_ERROR", "ArcGIS HTTP 503", { details: { status: 503 } }) },
    ]);
    await expect(runSearchNearby(cfg, nearby)).rejects.toThrow(/503/);
    expect(client.calls().filter(u => u.includes("/query"))).toHaveLength(1);
  });

  it("refus explicite d'ArcGIS (erreur enregistrée) → repli Haversine conservé", async () => {
    useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata" },
      { match: url => new URL(url).searchParams.has("geometry"), fixture: "error-failed-query" },
      { match: "/query", body: wcWithInternalFields() },
    ]);
    const r = await runSearchNearby(cfg, nearby);
    expect(r.spatialServerFilterUsed).toBe(false);
    expect(JSON.stringify(r.features).toLowerCase()).not.toContain("globalid");
  });
});

describe("Quota mémoire borné", () => {
  it("ne dépasse jamais maxKeys et garde le compteur global actif", async () => {
    const store = new InMemoryRateLimitStore(50);
    await store.increment("mcp:global", 60_000);
    for (let i = 0; i < 500; i++) {
      await store.increment(`mcp:ip:10.0.${Math.floor(i / 256)}.${i % 256}`, 60_000);
      if (i % 10 === 0) await store.increment("mcp:global", 60_000);
    }
    expect(store.size()).toBeLessThanOrEqual(50);
    const global = await store.increment("mcp:global", 60_000);
    expect(global.count).toBeGreaterThan(1);
  });

  it("purge d'abord les fenêtres expirées", async () => {
    const store = new InMemoryRateLimitStore(3);
    await store.increment("a", -1);
    await store.increment("b", -1);
    await store.increment("c", 60_000);
    await store.increment("d", 60_000);
    expect(store.size()).toBe(2);
    expect((await store.increment("c", 60_000)).count).toBe(2);
  });
});

describe("HTTP : lots JSON-RPC et en-têtes", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ["MCP_PUBLIC_READ_TOKEN", "MCP_RATE_LIMIT_ENABLED"]) saved[k] = process.env[k];
    delete process.env.MCP_PUBLIC_READ_TOKEN;
    process.env.MCP_RATE_LIMIT_ENABLED = "false";
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function post(body: unknown): Request {
    return new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    });
  }

  const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_services", arguments: {} } });

  it(`refuse un lot de plus de ${MAX_TOOL_CALLS_PER_REQUEST} appels d'outils sans rien exécuter`, async () => {
    const client = useArcgis([]);
    const batch = Array.from({ length: MAX_TOOL_CALLS_PER_REQUEST + 1 }, (_, i) => call(i + 1));
    const res = await handleHttpMcpRequest(post(batch));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32600);
    expect(body.error.message).toContain(String(MAX_TOOL_CALLS_PER_REQUEST));
    expect(client.callCount()).toBe(0);
  });

  it("accepte un lot au plafond", async () => {
    useArcgis([]);
    const batch = Array.from({ length: MAX_TOOL_CALLS_PER_REQUEST }, (_, i) => call(i + 1));
    const res = await handleHttpMcpRequest(post(batch));
    expect(res.status).not.toBe(400);
  });

  it("toutes les réponses MCP portent cache-control: no-store", async () => {
    useArcgis([]);
    const ok = await handleHttpMcpRequest(post(call(1)));
    expect(ok.headers.get("cache-control")).toBe("no-store");
    process.env.MCP_PUBLIC_READ_TOKEN = "jeton-de-test-audit";
    const denied = await handleHttpMcpRequest(post(call(1)));
    expect(denied.status).toBe(401);
    expect(denied.headers.get("cache-control")).toBe("no-store");
  });
});
