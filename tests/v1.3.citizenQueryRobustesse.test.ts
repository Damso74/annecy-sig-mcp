import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { LAYER_REGISTRY } from "../src/registry.js";
import { createAnnecySigMcpServer } from "../src/server.js";
import { runCitizenQuery, type CitizenQueryResult } from "../src/tools/citizenQuery.js";
import { isAppError } from "../src/utils/errors.js";
import {
  defaultRegistryMatchers,
  installMockArcgisClient,
  loadFixture,
  type FixtureMatcher,
  type MockArcgisClient,
} from "./helpers/mockArcgisClient.js";

/**
 * `citizen_query` — robustesse et absence d'invention (tests hors réseau).
 *
 * Toutes les réponses ArcGIS viennent de `tests/fixtures/arcgis/` via le client
 * mock strict : un appel non prévu échoue, aucune requête ne part vers le
 * portail SIG. Les données des fixtures sont fictives (aucune donnée
 * personnelle).
 *
 * Couvre : intentions ambiguës, adresse inconnue, couche absente ou en
 * erreur, jamais d'invention, mode public uniquement.
 */

const cfg = loadConfig();
const NO_INVENTION = "ne renseigne ni les horaires en temps réel";
const EQUIP_5 = "EQUIPEMENTS/MapServer/5";

let restore: (() => void) | null = null;

function useArcgis(matchers: FixtureMatcher[]): MockArcgisClient {
  const installed = installMockArcgisClient(matchers);
  restore = installed.restore;
  return installed.client;
}

afterEach(() => {
  restore?.();
  restore = null;
});

type WcFeature = { properties: Record<string, unknown> };

/** Libellés réellement présents dans la fixture WC (seule source autorisée). */
function wcFixtureLabels(): Set<string> {
  const fc = loadFixture("equipements-wc-query-geojson") as { features: WcFeature[] };
  return new Set(fc.features.map(f => String(f.properties.denomination)));
}

/** Réponse WC enrichie de champs internes fictifs qui ne doivent jamais sortir. */
function wcWithInternalFields() {
  const fc = structuredClone(loadFixture("equipements-wc-query-geojson")) as { features: WcFeature[] };
  for (const f of fc.features) {
    Object.assign(f.properties, {
      globalid: "{00000000-0000-0000-0000-00000000c0de}",
      created_user: "compte.interne.fictif",
      last_edited_user: "compte.interne.fictif",
    });
  }
  return fc;
}

/** Invariants communs à toute réponse : mode public, note « pas d'invention », jamais d'identifiant technique dans le texte. */
function expectCitizenInvariants(r: CitizenQueryResult) {
  expect(r.source).toEqual({ type: "annecy_sig_mcp_citizen_router", mode: "public" });
  const answer = r.citizenAnswer.toLowerCase();
  expect(answer).not.toMatch(/\bservicekey\b|\blayerid\b|\bobjectid\b/);
  if (r.status !== "answered") expect(r.items).toEqual([]);
}

describe("citizen_query — intentions ambiguës", () => {
  it("« toilettes ou parking ? » : une seule couche interrogée, nommée dans la réponse", async () => {
    const client = useArcgis(defaultRegistryMatchers());
    const r = await runCitizenQuery(cfg, { query: "toilettes ou parking ?" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("answered");
    expect(r.citizenAnswer).toContain("« WC publics »");
    // Pas de mélange de couches : tous les appels visent la même couche.
    expect(client.calls().length).toBeGreaterThan(0);
    for (const url of client.calls()) expect(url).toContain(EQUIP_5);
  });

  it("le choix de couche est déterministe pour une même question", async () => {
    const client = useArcgis([]);
    const first = await runCitizenQuery(cfg, { query: "toilettes publiques près de la mairie" });
    const second = await runCitizenQuery(cfg, { query: "toilettes publiques près de la mairie" });
    expect(second.recommendedArguments).toEqual(first.recommendedArguments);
    expect(second.citizenAnswer).toBe(first.citizenAnswer);
    expect(client.callCount()).toBe(0);
  });

  it.each([
    "bonjour",
    "renseignements",
    "déchetterie",
    "défibrillateur",
    "marché de noël",
    "zzz xxx yyy",
  ])("« %s » : hors périmètre, aucun appel ArcGIS, orientation vers les canaux officiels", async q => {
    const client = useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: q });
    expectCitizenInvariants(r);
    expect(r.status).toBe("out_of_scope");
    expect(r.citizenAnswer).toContain("canaux officiels");
    expect(r.limitations.join(" ")).toContain(NO_INVENTION);
    expect(client.callCount()).toBe(0);
  });

  it("question blanche ou d'un caractère : reformulation demandée, aucun appel", async () => {
    const client = useArcgis([]);
    for (const q of ["   ", "?"]) {
      const r = await runCitizenQuery(cfg, { query: q });
      expect(r.status).toBe("out_of_scope");
      expect(r.citizenAnswer).toContain("reformuler");
    }
    expect(client.callCount()).toBe(0);
  });
});

describe("citizen_query — adresse inconnue ou localisation inutilisable", () => {
  it("adresse en texte libre sans coordonnées : needs_location, aucune coordonnée fabriquée", async () => {
    const client = useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: "toilettes près du 12 rue Imaginaire" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("needs_location");
    expect(r.citizenAnswer).toContain("Précisez un lieu");
    // L'outil ne géocode pas : il ne doit ni inventer un point, ni répéter l'adresse comme trouvée.
    expect(r.recommendedArguments).not.toHaveProperty("lat");
    expect(r.recommendedArguments).not.toHaveProperty("lon");
    expect(r.citizenAnswer).not.toContain("Imaginaire");
    expect(client.callCount()).toBe(0);
  });

  it("latitude sans longitude : traitée comme absence de lieu, aucun appel", async () => {
    const client = useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques près d'ici", lat: 45.9 });
    expect(r.status).toBe("needs_location");
    expect(client.callCount()).toBe(0);
  });

  it("point hors d'Annecy (Paris) : aucun équipement d'Annecy présenté comme proche", async () => {
    // La fixture renvoie les WC d'Annecy quel que soit le point : le filtre de
    // distance côté serveur MCP doit les écarter plutôt que les afficher.
    useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata", label: "wc-meta" },
      { match: "/query", fixture: "equipements-wc-query-geojson", label: "wc-query" },
    ]);
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques près d'ici", lat: 48.8566, lon: 2.3522 });
    expectCitizenInvariants(r);
    expect(r.status).toBe("answered");
    expect(r.items).toEqual([]);
    expect(r.citizenAnswer).toContain("Aucun résultat à proximité");
  });

  it("coordonnées hors bornes : jamais de résultat présenté", async () => {
    useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata", label: "wc-meta" },
      { match: "/query", fixture: "equipements-wc-query-geojson", label: "wc-query" },
    ]);
    // Deux issues sûres : refus de validation explicite, ou réponse sans aucun élément.
    let r: CitizenQueryResult;
    try {
      r = await runCitizenQuery(cfg, { query: "toilettes publiques près d'ici", lat: 999, lon: 6.1 });
    } catch (e) {
      expect(isAppError(e) && e.code).toBe("VALIDATION_ERROR");
      return;
    }
    expectCitizenInvariants(r);
    expect(r.items).toEqual([]);
    expect(r.citizenAnswer).not.toMatch(/J'ai trouvé \d+/);
  });

  it("travaux « rue Imaginaire » : liste générale annoncée comme telle, jamais un chantier attribué à la rue", async () => {
    useArcgis(defaultRegistryMatchers());
    const r = await runCitizenQuery(cfg, { query: "travaux rue Imaginaire" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("answered");
    expect(r.recommendedTool).toBe("list_public_works");
    expect(r.citizenAnswer).toContain("indiquez un lieu");
    expect(JSON.stringify(r.items)).not.toContain("Imaginaire");
    expect(r.limitations.join(" ")).toContain("précision géographique est limitée");
  });
});

describe("citizen_query — plafonds des réponses publiques", () => {
  it.each([
    { query: "Toilettes publiques", tool: "query_layer" },
    { query: "Travaux", tool: "list_public_works" },
    { query: "Toilettes publiques", tool: "search_nearby", lat: 45.8992, lon: 6.1289 },
    { query: "Travaux", tool: "search_public_works_nearby", lat: 45.904, lon: 6.14 },
  ])("respecte le plafond du serveur et signale la liste partielle avec $tool", async ({ tool, ...input }) => {
    useArcgis(defaultRegistryMatchers());
    const result = await runCitizenQuery({ ...cfg, maxResultLimit: 1 }, { ...input, limit: 20 });
    expect(result).toMatchObject({ status: "answered", recommendedTool: tool, recommendedArguments: { limit: 1 } });
    expect(result.items).toHaveLength(1);
    expect(result.citizenAnswer).toContain("Liste partielle");
  });

  it("annonce les mêmes limites pour les travaux que pour les équipements sans position", async () => {
    const client = useArcgis(defaultRegistryMatchers());
    const result = await runCitizenQuery(cfg, { query: "Horaires des travaux" });
    expect(result.recommendedArguments?.limit).toBe(25);
    expect(new URL(client.calls()[0]!).searchParams.get("resultRecordCount")).toBe("25");
    expect(result.citizenAnswer).not.toContain("Liste partielle");
    expect(result.citizenAnswer).toContain("Je ne peux pas garantir les horaires");
  });
});

describe("citizen_query — couche absente ou indisponible", () => {
  it.each([
    ["couche introuvable côté ArcGIS", "error-layer-not-found"],
    ["requête refusée par ArcGIS", "error-failed-query"],
  ])("%s : statut error, aucun élément, aucune donnée inventée", async (_label, fixture) => {
    useArcgis([{ match: EQUIP_5, fixture, label: fixture }]);
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("error");
    expect(r.items).toEqual([]);
    expect(r.citizenAnswer).toContain("Réessayez");
    expect(r.citizenAnswer).not.toContain("WC ");
    expect(r.limitations[0]).toContain(NO_INVENTION);
  });

  it("panne réseau vers le portail : statut error, message citoyen sans détail technique", async () => {
    useArcgis([{ match: EQUIP_5, throwError: new TypeError("fetch failed"), label: "panne" }]);
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("error");
    expect(r.citizenAnswer).not.toContain("fetch failed");
  });

  it("couche vide : réponse « aucun élément », pas de liste inventée", async () => {
    useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata", label: "wc-meta" },
      { match: "/query", fixture: "empty-sample", label: "vide" },
    ]);
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("answered");
    expect(r.items).toEqual([]);
    expect(r.citizenAnswer).toContain("Aucun élément trouvé");
  });

  it("service travaux indisponible : statut error, jamais de liste de chantiers", async () => {
    useArcgis([{ match: "TRAVAUX/MapServer", fixture: "error-failed-query", label: "travaux-ko" }]);
    const r = await runCitizenQuery(cfg, { query: "y a-t-il des travaux dans ma rue ?" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("error");
    expect(r.items).toEqual([]);
    expect(r.citizenAnswer).toContain("temporairement indisponible");
  });

  it("toute couche proposée existe dans le registre et est publique", async () => {
    useArcgis([]);
    const publicLayers = new Set(
      LAYER_REGISTRY.filter(l => l.visibility === "public").map(l => `${l.serviceKey}/${l.layerId}`),
    );
    const questions = [
      "toilettes publiques près de la mairie",
      "places PMR près du Pâquier",
      "où charger ma voiture électrique près du centre",
      "parkings vélos proches de la gare",
      "piscine près de chez moi",
      "école près de chez moi",
      "parking près du lac",
    ];
    for (const query of questions) {
      const r = await runCitizenQuery(cfg, { query });
      const args = r.recommendedArguments as { serviceKey?: string; layerId?: number } | undefined;
      if (args?.serviceKey === undefined) continue;
      expect(publicLayers, query).toContain(`${args.serviceKey}/${args.layerId}`);
      expect(args.serviceKey, query).not.toBe("travaux");
    }
  });
});

describe("citizen_query — jamais d'invention", () => {
  it("chaque élément cité vient de la réponse ArcGIS, et le compte annoncé est exact", async () => {
    useArcgis(defaultRegistryMatchers());
    const r = await runCitizenQuery(cfg, { query: "toilettes publiques" });
    expect(r.status).toBe("answered");
    const labels = wcFixtureLabels();
    expect(r.items.length).toBeGreaterThan(0);
    for (const item of r.items) expect(labels).toContain(item.label);
    expect(r.citizenAnswer).toContain(`Voici ${r.items.length} élément(s)`);
  });

  it("question sur les horaires : aucune heure affirmée dans la réponse, limite rappelée", async () => {
    useArcgis(defaultRegistryMatchers());
    const r = await runCitizenQuery(cfg, { query: "horaires des toilettes publiques" });
    expectCitizenInvariants(r);
    // La fixture contient des horaires (08:00-19:00…) : ils ne sont pas repris comme vérité.
    expect(r.citizenAnswer).not.toMatch(/\d{1,2}[:h]\d{2}/);
    expect(JSON.stringify(r.items)).not.toMatch(/\d{2}:\d{2}-\d{2}:\d{2}/);
    expect(r.limitations.join(" ")).toContain(NO_INVENTION);
    expect(r.citizenAnswer).toContain("à vérifier via les canaux officiels");
  });

  it.each([
    "coordonnées personnelles des agents de la voirie",
    "salaire des agents municipaux",
    "certificat officiel pour la voirie",
  ])("« %s » : refus sans aucun appel ArcGIS ni couche proposée", async q => {
    const client = useArcgis([]);
    const r = await runCitizenQuery(cfg, { query: q });
    expectCitizenInvariants(r);
    expect(r.status).toBe("out_of_scope");
    expect(r.recommendedTool).toBeUndefined();
    expect(client.callCount()).toBe(0);
  });
});

describe("citizen_query — mode public uniquement", () => {
  async function connectStdioInternal() {
    // Pire cas : transport stdio local avec un mode par défaut « internal ».
    const server = createAnnecySigMcpServer(cfg, { transport: "stdio", defaultMode: "internal" });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "citizen-public-test", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientT);
    return { client, server };
  }

  it("couche à champs internes (Administration) : seuls les champs publics sont demandés et restitués", async () => {
    // La couche 0 déclare des champs internes (mail, titre…). On les ajoute,
    // avec des valeurs fictives, aux métadonnées et à la réponse ArcGIS.
    const meta = structuredClone(loadFixture("equipements-admin-metadata")) as {
      fields: Array<Record<string, unknown>>;
    };
    meta.fields.push(
      { name: "mail", type: "esriFieldTypeString", alias: "mail" },
      { name: "titre", type: "esriFieldTypeString", alias: "titre" },
    );
    const fc = structuredClone(loadFixture("equipements-admin-query-geojson")) as { features: WcFeature[] };
    for (const f of fc.features) Object.assign(f.properties, { mail: "contact.fictif@example.invalid", titre: "Titre interne fictif" });
    const arcgis = useArcgis([
      { match: "f=pjson", body: meta, label: "admin-meta" },
      { match: "/query", body: fc, label: "admin-query" },
    ]);
    const r = await runCitizenQuery(cfg, { query: "services administratifs" });
    expectCitizenInvariants(r);
    expect(r.status).toBe("answered");
    const text = JSON.stringify(r);
    expect(text).not.toContain("example.invalid");
    expect(text).not.toContain("Titre interne fictif");
    const query = arcgis.calls().find(u => u.includes("/query"));
    const outFields = (new URL(query as string).searchParams.get("outFields") ?? "").split(",");
    expect(outFields).not.toContain("mail");
    expect(outFields).not.toContain("titre");
  });

  it("le schéma d'entrée n'expose aucun paramètre mode", async () => {
    const { client, server } = await connectStdioInternal();
    try {
      const { tools } = await client.listTools();
      const tool = tools.find(t => t.name === "citizen_query");
      expect(tool).toBeDefined();
      expect(Object.keys(tool?.inputSchema.properties ?? {})).not.toContain("mode");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("même avec mode=internal demandé sur un serveur internal, la requête et la sortie restent publiques", async () => {
    const arcgis = useArcgis([
      { match: "f=pjson", fixture: "equipements-wc-metadata", label: "wc-meta" },
      { match: "/query", body: wcWithInternalFields(), label: "wc-query" },
    ]);
    const { client, server } = await connectStdioInternal();
    try {
      const res = await client.callTool({
        name: "citizen_query",
        arguments: { query: "toilettes publiques", mode: "internal" },
      });
      expect(res.isError).toBeFalsy();
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      const out = JSON.parse(text) as CitizenQueryResult;
      expect(out.source.mode).toBe("public");
      expect(out.status).toBe("answered");
      // Rien d'interne ne sort, même si ArcGIS le renvoie.
      expect(text).not.toContain("compte.interne.fictif");
      expect(text).not.toContain("c0de");
      expect(text.toLowerCase()).not.toContain("globalid");
      // Les champs demandés à ArcGIS sont ceux du profil public.
      const query = arcgis.calls().find(u => u.includes("/query"));
      expect(query).toBeDefined();
      const outFields = new URL(query as string).searchParams.get("outFields") ?? "";
      expect(outFields.toLowerCase()).not.toContain("globalid");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
