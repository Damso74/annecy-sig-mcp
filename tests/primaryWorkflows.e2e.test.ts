import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it, vi } from "vitest";
import { clearArcgisHttpCache } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";
import { handleHttpMcpRequest } from "../src/runtime/httpHandler.js";
import { InMemoryRateLimitStore, setRateLimitStoreForTests } from "../src/runtime/rateLimit.js";
import { createMockArcgisClient } from "./helpers/mockArcgisClient.js";
import { citizenEquipment, workflowFixtures, worksQuery } from "./helpers/workflowFixtures.js";

const endpoint = new URL("http://localhost/api/mcp");

function createHttpWorkflow() {
  const config = loadConfig();
  const fixture = createMockArcgisClient(workflowFixtures());
  const credential = randomUUID();
  const scoped = { ...config, remote: { ...config.remote, rateLimitEnabled: true, publicReadToken: credential } };
  setRateLimitStoreForTests(new InMemoryRateLimitStore());
  vi.stubGlobal("fetch", async (input: string) => Response.json(await fixture.getJson(input, scoped)));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const client = new Client({ name: "parcours-public", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${credential}` } },
    fetch: async (input, init) => handleHttpMcpRequest(new Request(input, init), { config: scoped }),
  });
  return { client, transport, fixture };
}

async function call<T>(client: Client, name: string, args: Record<string, unknown>, isError = false): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError ?? false).toBe(isError);
  const content = result.content as { type: string; text?: string }[];
  expect(content[0]?.type).toBe("text");
  return JSON.parse(content[0]!.text!) as T;
}

afterEach(() => {
  clearArcgisHttpCache();
  setRateLimitStoreForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("parcours citoyen HTTP : demande une position puis trouve l’équipement le plus proche", async () => {
  const { client, transport, fixture } = createHttpWorkflow();
  const query = "Où sont les WC publics près de moi ?";
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map(tool => tool.name)).toContain("citizen_query");
    expect(await call(client, "citizen_query", { query })).toMatchObject({ status: "needs_location", items: [] });
    expect(fixture.callCount()).toBe(0);

    const result = await call(client, "citizen_query", { query, lat: 0, lon: 0, radiusMeters: 500, limit: 1 });
    expect(result).toMatchObject({ status: "answered", recommendedTool: "search_nearby", items: [{
      ...citizenEquipment, distance_m: expect.any(Number), geometry: { type: "Point", coordinates: [0.001, 0] },
    }] });
    expect(fixture.calls().some(url => new URL(url).searchParams.get("distance") === "500")).toBe(true);

    const listing = await call(client, "citizen_query", { query: "Liste des WC publics", limit: 2 });
    expect(listing).toMatchObject({ status: "answered", recommendedTool: "query_layer", items: [
      { label: "WC fictifs éloignés" }, { ...citizenEquipment },
    ] });
  } finally {
    await client.close();
  }
});

it("parcours travaux HTTP : liste les chantiers voisins dans leur projection publique", async () => {
  const { client, transport, fixture } = createHttpWorkflow();
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map(tool => tool.name)).not.toContain("list_current_works");
    const query = "Y a-t-il des travaux près de moi ?";
    const args = { query, lat: 0, lon: 0, radiusMeters: 500, limit: 1 };
    const result = await call(client, "citizen_query", args);
    expect(result).toMatchObject({ status: "answered", recommendedTool: "search_public_works_nearby", items: [{
      label: "Réfection fictive", address: "Secteur fictif", distance_m: expect.any(Number),
      properties: { id_public: expect.stringMatching(/^pw_[0-9a-f]{12}$/), statut_public: "En cours" },
    }] });
    expect(JSON.stringify(result)).not.toMatch(/DOSSIER-FICTIF-1|annexe\.pdf/);

    fixture.prepend({ match: worksQuery, body: { error: { code: 499, message: "indication synthétique du fournisseur" } } });
    const unavailable = await call(client, "search_public_works_nearby", { latitude: 0, longitude: 0, radiusMeters: 400 }, true);
    expect(unavailable).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(JSON.stringify(unavailable)).not.toContain("indication synthétique");
    const noAccess = await call(client, "citizen_query", { query: "Liste des travaux" });
    expect(noAccess).toMatchObject({ status: "error", items: [], limitations: expect.arrayContaining(["Accès refusé."]) });
    expect(JSON.stringify(noAccess)).not.toContain("indication synthétique");
  } finally {
    await client.close();
  }
});

it("parcours DSI stdio : lance le serveur, inventorie la couche et exporte le rapport JSON", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "annecy-stdio-parcours-"));
  const client = new Client({ name: "parcours-dsi", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("./helpers/workflowStdio.ts", import.meta.url))],
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { REPORT_OUTPUT_DIR: sandbox, CONTRACT_POLICY: "strict" },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain("list_current_works");
    const target = { serviceKey: "travaux", layerId: 3 };
    const report = await call<{ structured: unknown; output: { path: string; format: string } }>(client, "generate_inventory_report", {
      mode: "internal", targets: [target], sampleLimit: 1, format: "json", writeOutput: true,
    });
    expect(report.structured).toMatchObject({ keepInternal: [{ ...target, visibility: "internal" }] });
    expect(report.output.format).toBe("json");
    expect(dirname(report.output.path)).toBe(sandbox);
    const exported = JSON.parse(await readFile(report.output.path, "utf8"));
    expect(exported).toMatchObject({ exportMeta: { mode: "internal", filters: { targets: [target] } },
      keepInternal: [{ ...target, visibility: "internal" }] });
  } finally {
    await client.close();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 10_000);
