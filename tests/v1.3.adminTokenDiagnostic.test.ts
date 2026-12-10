import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleHttpInternalHealthRequest } from "../src/runtime/httpHandler.js";
import { InMemoryRateLimitStore, setRateLimitStoreForTests } from "../src/runtime/rateLimit.js";

/**
 * `/api/health/internal` : un refus reste un 401 identique pour le client,
 * mais la cause part dans les journaux serveur. On distingue ainsi un
 * `MCP_ADMIN_TOKEN` non configuré d'un simple appel sans jeton ou avec un
 * mauvais jeton (confusion déjà rencontrée en exploitation).
 */

const PUBLIC_TOKEN = "public-token-not-a-secret";
const ADMIN_TOKEN = "admin-token-not-a-secret";
const ENV_KEYS = ["REMOTE_PUBLIC_ONLY", "DEFAULT_MODE", "MCP_PUBLIC_READ_TOKEN", "MCP_ADMIN_TOKEN", "MCP_RATE_LIMIT_ENABLED"];
const original = { ...process.env };
let logs: string[] = [];

beforeEach(() => {
  process.env.REMOTE_PUBLIC_ONLY = "true";
  process.env.DEFAULT_MODE = "public";
  process.env.MCP_RATE_LIMIT_ENABLED = "false";
  delete process.env.MCP_PUBLIC_READ_TOKEN;
  delete process.env.MCP_ADMIN_TOKEN;
  setRateLimitStoreForTests(new InMemoryRateLimitStore(), "memory");
  logs = [];
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setRateLimitStoreForTests(null);
  for (const k of ENV_KEYS) {
    if (original[k] === undefined) delete process.env[k];
    else process.env[k] = original[k];
  }
});

function request(authorization?: string): Request {
  return new Request("http://localhost/api/health/internal", {
    headers: authorization ? { authorization } : {},
  });
}

function denialReasons(): string[] {
  return logs
    .map(l => JSON.parse(l) as { event?: string; reason?: string })
    .filter(e => e.event === "health.internal.denied")
    .map(e => e.reason ?? "");
}

async function expectGenericRefusal(res: Response) {
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({
    status: "error",
    error: "Authentification requise pour /api/health/internal.",
  });
}

describe("/api/health/internal — cause du refus journalisée, jamais exposée", () => {
  it.each([
    ["jeton admin non configuré", undefined, undefined, `Bearer ${ADMIN_TOKEN}`, "admin-token-missing"],
    ["jeton admin identique au jeton public", PUBLIC_TOKEN, PUBLIC_TOKEN, `Bearer ${PUBLIC_TOKEN}`, "admin-token-reuses-public"],
    ["appel sans en-tête Authorization", PUBLIC_TOKEN, ADMIN_TOKEN, undefined, "missing"],
    ["mauvais jeton", PUBLIC_TOKEN, ADMIN_TOKEN, "Bearer mauvais-jeton", "invalid"],
    ["jeton public au lieu du jeton admin", PUBLIC_TOKEN, ADMIN_TOKEN, `Bearer ${PUBLIC_TOKEN}`, "invalid"],
    ["schéma autre que Bearer", PUBLIC_TOKEN, ADMIN_TOKEN, `Basic ${ADMIN_TOKEN}`, "wrong-scheme"],
  ])("%s → 401 générique, raison « %s » côté serveur", async (_label, publicToken, adminToken, auth, reason) => {
    if (publicToken) process.env.MCP_PUBLIC_READ_TOKEN = publicToken;
    if (adminToken) process.env.MCP_ADMIN_TOKEN = adminToken;
    const res = await handleHttpInternalHealthRequest(request(auth));
    await expectGenericRefusal(res);
    expect(denialReasons()).toEqual([reason]);
    // Les journaux ne contiennent jamais la valeur d'un jeton.
    const all = logs.join("\n");
    expect(all).not.toContain(ADMIN_TOKEN);
    expect(all).not.toContain(PUBLIC_TOKEN);
  });

  it("bon jeton admin → 200, aucun refus journalisé", async () => {
    process.env.MCP_PUBLIC_READ_TOKEN = PUBLIC_TOKEN;
    process.env.MCP_ADMIN_TOKEN = ADMIN_TOKEN;
    const res = await handleHttpInternalHealthRequest(request(`Bearer ${ADMIN_TOKEN}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { config: { adminTokenConfigured: boolean } };
    expect(body.config.adminTokenConfigured).toBe(true);
    expect(denialReasons()).toEqual([]);
  });
});
