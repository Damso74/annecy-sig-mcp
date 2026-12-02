import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearArcgisHttpCache, networkArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { handleHttpInternalHealthRequest, handleHttpMcpRequest } from "../src/runtime/httpHandler.js";

const fetchMock = vi.fn<typeof fetch>();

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

async function callPublicTool(name: string, args: Record<string, unknown>, expectedCode: string) {
  const request = new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await handleHttpMcpRequest(request, { config: publicConfig() });
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content[0].text)).toMatchObject({ error: { code: expectedCode } });
  expect(fetchMock).not.toHaveBeenCalled();
}

describe("Frontières de sécurité HTTP", () => {
  it("applique le périmètre public malgré une configuration HTTP permissive", async () => {
    await callPublicTool("describe_layer", { serviceKey: "travaux", layerId: 3, mode: "internal" }, "FORBIDDEN");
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
    await callPublicTool(name, { ...args, writeOutput: true }, "FORBIDDEN");
  });

  it.each(["query_layer", "count_layer", "search_nearby"])("%s refuse un filtre trop long", async name => {
    await callPublicTool(name, {
      serviceKey: "equipements",
      layerId: 5,
      where: "x".repeat(501),
      ...(name === "search_nearby" ? { lat: 0, lon: 0 } : {}),
    }, "VALIDATION_ERROR");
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
