import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryLayerRequest } from "../src/arcgis/client.js";
import { clearArcgisHttpCache, networkArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { getLayerEntry } from "../src/registry.js";
import { handleHttpInternalHealthRequest, handleHttpMcpRequest } from "../src/runtime/httpHandler.js";

const fetchMock = vi.fn<typeof fetch>();

const queryParams = {
  serviceKey: "equipements", servicePath: "FLUX_SITE_INTERNET/EQUIPEMENTS/MapServer", layerId: 5,
  where: "1=1", outFields: "OBJECTID", returnGeometry: true, outSR: 4326, limit: 5,
};

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("Appel réseau inattendu"));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearArcgisHttpCache();
});

function publicConfig() {
  const config = loadConfig();
  return {
    ...config,
    remote: {
      ...config.remote,
      publicOnly: false,
      allowInternalTools: true,
      rateLimitEnabled: false,
      publicReadToken: undefined,
      adminToken: undefined,
    },
  };
}

describe("Formats de réponse ArcGIS", () => {
  it.each([new Response(null, { status: 406 }), Response.json({ error: { code: 400 } }), Response.json({})])(
    "essaie Esri JSON lorsque le format GeoJSON est refusé ou absent", async primary => {
      fetchMock.mockResolvedValueOnce(primary);
      fetchMock.mockResolvedValueOnce(Response.json({ features: [{ attributes: { OBJECTID: 1 } }] }));
      const result = await queryLayerRequest(queryParams, loadConfig());
      expect(result).toMatchObject({ formatUsed: "json", features: [{ properties: { OBJECTID: 1 } }] });
      expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("f"))).toEqual(["geojson", "json"]);
    },
  );

  it.each([new Response(null, { status: 403 }), new Response(null, { status: 503 }), Response.json({ error: { code: 499 } })])(
    "propage les erreurs d’accès ou d’indisponibilité dès le premier appel", async primary => {
      fetchMock.mockResolvedValueOnce(primary);
      await expect(queryLayerRequest(queryParams, loadConfig())).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("distingue une réponse invalide d’une couche vide", async () => {
    fetchMock.mockImplementation(async () => Response.json({}));
    await expect(queryLayerRequest(queryParams, loadConfig())).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

async function callPublicTool(name: string, args: Record<string, unknown>) {
  const request = new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await handleHttpMcpRequest(request, { config: publicConfig() });
  expect(response.status).toBe(200);
  return (await response.json()).result;
}

async function expectPublicRefusal(name: string, args: Record<string, unknown>, expectedCode?: string) {
  const result = await callPublicTool(name, args);
  expect(result.isError).toBe(true);
  if (expectedCode) expect(JSON.parse(result.content[0].text)).toMatchObject({ error: { code: expectedCode } });
  expect(fetchMock).not.toHaveBeenCalled();
}

describe("Frontières de sécurité HTTP", () => {
  it("applique le périmètre public malgré une configuration HTTP permissive", async () => {
    await expectPublicRefusal("describe_layer", { serviceKey: "travaux", layerId: 3, mode: "internal" }, "FORBIDDEN");
  });

  it("exige le Bearer admin pour le diagnostic lorsque les deux accès sont configurés", async () => {
    const config = publicConfig();
    const publicReadToken = randomUUID();
    const adminToken = randomUUID();
    const options = { config: { ...config, remote: { ...config.remote, publicReadToken, adminToken } } };
    const healthRequest = (credential: string) => new Request("http://localhost/api/health/internal", {
      headers: { authorization: `Bearer ${credential}` },
    });

    const denied = await handleHttpInternalHealthRequest(healthRequest(publicReadToken), options);
    expect(denied.status).toBe(401);
    const allowed = await handleHttpInternalHealthRequest(healthRequest(adminToken), options);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("cache-control")).toBe("no-store");
    const shared = { config: { ...config, remote: { ...config.remote, publicReadToken, adminToken: publicReadToken } } };
    const deniedShared = await handleHttpInternalHealthRequest(healthRequest(publicReadToken), shared);
    expect(deniedShared.status).toBe(401);
    expect(deniedShared.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["generate_inventory_report", {}],
    ["generate_open_data_brief", {}],
    ["generate_chatbot_readiness_report", {}],
    ["generate_layer_action_plan", { serviceKey: "equipements", layerId: 5 }],
  ] as const)("%s réserve l’écriture des rapports à stdio", async (name, args) => {
    await expectPublicRefusal(name, { ...args, writeOutput: true }, "FORBIDDEN");
  });

  it.each(["query_layer", "count_layer", "search_nearby"])("%s limite les filtres aux champs publics", async name => {
    const args = {
      serviceKey: "equipements",
      layerId: 5,
      ...(name === "search_nearby" ? { lat: 0, lon: 0 } : {}),
    };
    await expectPublicRefusal(name, { ...args, where: "1=1" });
    await expectPublicRefusal(name, { ...args, filters: [{ field: "unlisted", op: "eq", value: 1 }] }, "VALIDATION_ERROR");
  });

  it("canonise les champs et échappe le texte du filtre destiné à ArcGIS", async () => {
    const field = getLayerEntry("equipements", 5)!.publicFields.find(name => name.toLowerCase() !== "objectid")!;
    const actual = field.toUpperCase();
    fetchMock.mockResolvedValueOnce(Response.json({ fields: [{ name: actual, type: "esriFieldTypeString" }] }));
    fetchMock.mockResolvedValueOnce(Response.json({ count: 2 }));
    const result = await callPublicTool("count_layer", {
      serviceKey: "equipements", layerId: 5,
      filters: [{ field: field.toUpperCase(), op: "eq", value: "Banc d'essai" }],
    });
    expect(result.isError).not.toBe(true);
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).searchParams.get("where")).toBe(`${actual} = 'Banc d''essai'`);
  });

  it.each(["query_layer", "count_layer", "search_nearby"])("%s rejette un type ArcGIS incompatible avant le prédicat", async name => {
    const field = getLayerEntry("equipements", 5)!.publicFields[0]!;
    fetchMock.mockResolvedValueOnce(Response.json({ fields: [{ name: field, type: "esriFieldTypeOID" }] }));
    const result = await callPublicTool(name, {
      serviceKey: "equipements", layerId: 5,
      filters: [{ field, op: "eq", value: "incompatible" }],
      ...(name === "search_nearby" ? { lat: 0, lon: 0 } : {}),
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get("f")).toBe("pjson");
  });

  it("transmet le filtre de date normalisé à ArcGIS", async () => {
    const field = getLayerEntry("equipements", 5)!.publicFields[0]!;
    fetchMock.mockResolvedValueOnce(Response.json({ fields: [{ name: field, type: "esriFieldTypeDateOnly" }] }));
    fetchMock.mockResolvedValueOnce(Response.json({ count: 2 }));
    const result = await callPublicTool("count_layer", {
      serviceKey: "equipements", layerId: 5,
      filters: [{ field, op: "gte", value: "2024-02-29" }],
    });
    expect(result.isError).not.toBe(true);
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).searchParams.get("where")).toBe(`${field} >= date '2024-02-29'`);
  });

  it("renvoie un code stable quand ArcGIS fournit un diagnostic libre", async () => {
    const detail = "Diagnostic synthétique du serveur amont";
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 400, message: detail } }));
    const result = await callPublicTool("count_layer", { serviceKey: "equipements", layerId: 5 });
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: { code: "ARCGIS_ERROR", message: "Le service ArcGIS n’a pas pu répondre. Réessayez dans quelques instants." },
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(detail);
  });

  it("renvoie le même format pour une erreur de validation du SDK", async () => {
    const result = await callPublicTool("list_services", { mode: "exemple-invalide" });
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: { code: "VALIDATION_ERROR", message: "Paramètres invalides. Vérifiez les champs requis, leurs types et les valeurs acceptées." },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Frontière réseau ArcGIS", () => {
  const base = "https://arcgis.example.test/rest/services";

  it.each(["https://other.example.test/rest/services", "http://arcgis.example.test/rest/services"])(
    "refuse une destination hors politique avant fetch (%s)", async url => {
      const config = { ...publicConfig(), annecySigBaseUrl: base, allowedHost: "arcgis.example.test" };
      await expect(networkArcgisHttpClient.getJson(url, config)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("ne suit pas une redirection ArcGIS", async () => {
    const config = { ...publicConfig(), annecySigBaseUrl: base, allowedHost: "arcgis.example.test" };
    fetchMock.mockResolvedValueOnce(Response.redirect("https://other.example.test/", 302));

    await expect(networkArcgisHttpClient.getJson(base, config)).rejects.toMatchObject({ code: "ARCGIS_ERROR" });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(base, expect.objectContaining({ method: "GET", redirect: "manual" }));
  });
});
