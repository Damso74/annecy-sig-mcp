import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import type { InventoryLayerRow, InventoryRunResult } from "../src/inventory/types.js";
import { runInventoryAllLayers } from "../src/tools/inventoryAllLayers.js";
import { runDescribeLayer } from "../src/tools/describeLayer.js";
import { runGenerateInventoryReport } from "../src/tools/generateInventoryReport.js";
import { runGenerateOpenDataBrief } from "../src/tools/generateOpenDataBrief.js";
import {
  assessChatbotReadiness,
  runGenerateChatbotReadinessReport,
} from "../src/tools/generateChatbotReadinessReport.js";
import { runGenerateLayerActionPlan } from "../src/tools/generateLayerActionPlan.js";
import { runGenerateInternalDashboardBrief } from "../src/tools/generateInternalDashboardBrief.js";
import { runRecommendOpenDataCandidates } from "../src/tools/recommendOpenData.js";
import { runListCurrentWorks, runListLateWorks } from "../src/tools/works.js";
import { writeReportOutput } from "../src/utils/reportOutput.js";
import { deferred } from "./helpers/deferred.js";

vi.mock("../src/tools/inventoryAllLayers.js", () => ({ runInventoryAllLayers: vi.fn() }));
vi.mock("../src/tools/describeLayer.js", () => ({ runDescribeLayer: vi.fn() }));
vi.mock("../src/tools/works.js", () => ({ runListCurrentWorks: vi.fn(), runListLateWorks: vi.fn() }));
vi.mock("../src/utils/reportOutput.js", () => ({ writeReportOutput: vi.fn() }));
vi.mock("../src/tools/recommendOpenData.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/tools/recommendOpenData.js")>(),
  runRecommendOpenDataCandidates: vi.fn(),
}));

type Recommendation = Awaited<ReturnType<typeof runRecommendOpenDataCandidates>>;
type Fixture = {
  inventory: InventoryRunResult;
  currentWorks: Awaited<ReturnType<typeof runListCurrentWorks>>;
  lateWorks: Awaited<ReturnType<typeof runListLateWorks>>;
};
const fixture = JSON.parse(readFileSync(new URL("./fixtures/quality/reports-inputs.json", import.meta.url), "utf8")) as Fixture;
const cfg = { ...loadConfig(), maxResultLimit: 50 };

function inventory(rows: InventoryLayerRow[] = structuredClone(fixture.inventory.layers)): InventoryRunResult {
  const inv = structuredClone(fixture.inventory);
  inv.layers = rows;
  inv.source.layersScanned = rows.length;
  inv.source.diagnostics = {
    failedSamples: rows.filter(row => row.sampleStatus === "failed").length,
    emptySamples: rows.filter(row => row.sampleStatus === "empty").length,
    geometryUnknownLayers: rows.filter(row => row.geometryStatus === "unknown").length,
  };
  return inv;
}

function row(overrides: Partial<InventoryLayerRow> = {}): InventoryLayerRow {
  return { ...structuredClone(fixture.inventory.layers[0]!), ...overrides };
}

function recommendation(): Recommendation {
  const ready = row();
  return {
    mode: "public",
    greenCandidates: [ready],
    orangeCandidates: [],
    redCandidates: [],
    layerAssessments: [{
      serviceKey: ready.serviceKey, layerId: ready.layerId, layerName: ready.layerName,
      tier: "green", tierReason: "Fixture publiable", blockingIssues: [], recommendedFixes: [],
      publicationReadiness: "publishable_now", usageStatus: "ready",
    }],
    reasoning: [],
    recommendedNextActions: [],
    source: {
      type: "annecy_sig_mcp_open_data_recommendation", schemaVersion: "open_data.v1", serverVersion: "fixture",
      inventory: structuredClone(fixture.inventory.source), samplingMode: "standard",
      samplingReliabilityNote: "Note de fiabilité synthétique.",
    },
    samplingAudit: { failedSampleLayers: [], emptySampleLayers: [], geometryUnknownLayers: [] },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
  vi.mocked(runInventoryAllLayers).mockResolvedValue(inventory());
  vi.mocked(runRecommendOpenDataCandidates).mockResolvedValue(recommendation());
  vi.mocked(runListCurrentWorks).mockResolvedValue(structuredClone(fixture.currentWorks));
  vi.mocked(runListLateWorks).mockResolvedValue(structuredClone(fixture.lateWorks));
  vi.mocked(runDescribeLayer).mockResolvedValue({
    serviceKey: "equipements", layerId: 5, layerName: "WC fictifs", mode: "public",
    geometryType: "esriGeometryPoint", objectIdField: "OBJECTID", supportsQuery: true, capabilities: "Query",
    registry: {
      layerName: "WC fictifs", visibility: "public", riskLevel: "green", description: "Fixture",
      useCases: [], semanticMappings: { labelField: "denomination" },
    },
    exposedFields: [],
    fieldAlignment: {
      validFields: ["DENOMINATION"], missingFields: [], ignoredFieldsPreview: ["CHAMP_TECHNIQUE"],
      objectIdField: "OBJECTID", geometryType: "esriGeometryPoint", supportsQuery: true,
    },
    sanitizedLayerMetadata: {}, includeRawMetadata: false, warnings: [],
    source: { type: "arcgis_layer", path: "EQUIPEMENTS/MapServer", serverVersion: "fixture" },
  });
});

afterEach(() => {
  expect(writeReportOutput).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("qualité — rapport d’inventaire", () => {
  it("sépare échec technique et nettoyage métier dans les compteurs et les listes", async () => {
    const failed = row({ layerId: 0, sampleStatus: "failed", sampleError: "Panne simulée", geometryStatus: "unknown",
      usageStatus: "to_investigate_technically", preliminaryQualityScore: 0 });
    const dirty = row({ layerId: 1, usageStatus: "needs_data_cleaning", preliminaryQualityScore: 40,
      usageWarnings: ["Champs registre absents : ancien_champ", "Libellés incomplets"] });
    vi.mocked(runInventoryAllLayers).mockResolvedValue(inventory([row(), failed, dirty]));
    const result = await runGenerateInventoryReport(cfg, { mode: "public", format: "json" });
    expect(result.structured.countsSummary).toMatchObject({ ready: 1, toClean: 1, toInvestigateTechnically: 1 });
    expect(result.structured.samplingFailureCount).toBe(1);
    expect(result.structured.geometryUnknownCount).toBe(1);
    expect(result.structured.toInvestigateTechnically).toMatchObject([{ layerId: 0, sampleError: "Panne simulée" }]);
    expect(result.structured.toClean[0]?.reasons).toContain("Libellés incomplets");
    expect(result.structured.toClean[0]?.reasons.join(" ")).not.toContain("ancien_champ");
    expect(JSON.parse(result.body)).toEqual(result.structured);
  });

  it("plafonne les classements à cinq sans réordonner l’inventaire source", async () => {
    const scores = [20, 90, 40, 100, 30, 80, 10];
    const inv = inventory(scores.map((score, layerId) => row({ layerId, preliminaryQualityScore: score })));
    const original = structuredClone(inv);
    vi.mocked(runInventoryAllLayers).mockResolvedValue(inv);
    const result = await runGenerateInventoryReport(cfg, { mode: "public", format: "json" });
    expect(result.structured.top5Best.map(layer => layer.score)).toEqual([100, 90, 80, 40, 30]);
    expect(result.structured.top5Worst.map(layer => layer.score)).toEqual([10, 20, 30, 40, 80]);
    expect(inv).toEqual(original);
  });

  it("rejette un échantillon supérieur au plafond avant d’appeler l’inventaire", async () => {
    await expect(runGenerateInventoryReport(cfg, {
      mode: "public", format: "json", sampleLimit: 1_000,
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(runInventoryAllLayers).not.toHaveBeenCalled();
  });

  it("transmet le périmètre et l’échantillon maximal avant de produire le Markdown", async () => {
    const targets = [{ serviceKey: "equipements", layerId: 5 }];
    const result = await runGenerateInventoryReport(cfg, {
      mode: "public", format: "markdown", sampleLimit: 50, concurrency: 1, targets, fast: true,
    });
    expect(runInventoryAllLayers).toHaveBeenCalledWith(cfg, {
      mode: "public", sampleLimit: 50, concurrency: 1, serviceKeys: undefined, targets, fast: true,
    });
    expect(result.body).toContain("# Rapport d’inventaire SIG Annecy");
    expect(result.output).toBeUndefined();
  });
});

describe("qualité — brief open data", () => {
  it("répartit les cinq décisions de publication et conserve la réserve sur l’échantillonnage", async () => {
    const rec = recommendation();
    const decisions = ["publishable_now", "publishable_after_light_cleanup", "requires_business_validation",
      "requires_legal_review", "do_not_publish"] as const;
    rec.layerAssessments = decisions.map((publicationReadiness, layerId) => ({
      ...rec.layerAssessments[0]!, layerId, publicationReadiness,
    }));
    rec.samplingAudit.failedSampleLayers = [{ serviceKey: "equipements", layerId: 8, layerName: "Échec fictif" }];
    rec.samplingAudit.emptySampleLayers = [{ serviceKey: "mobilite", layerId: 10, layerName: "Vide fictif" }];
    vi.mocked(runRecommendOpenDataCandidates).mockResolvedValue(rec);
    const result = await runGenerateOpenDataBrief(cfg, { mode: "public", format: "json" });
    expect(result.structured.candidatsPubliableRapidement.map(layer => layer.layerId)).toEqual([0]);
    expect(result.structured.candidatsNettoyageLeger.map(layer => layer.layerId)).toEqual([1]);
    expect(result.structured.candidatsValidationMetier.map(layer => layer.layerId)).toEqual([2]);
    expect(result.structured.exclusOuCadreJuridique.map(layer => layer.layerId)).toEqual([3, 4]);
    expect(result.structured.samplingReliabilityNote).toContain("1 couche(s) avec échantillon en échec, 1 avec échantillon vide");
    expect(result.structured.samplingReliabilityNote).toContain("Note de fiabilité synthétique.");
  });

  it("conserve le niveau travaux préexistant pendant et après une erreur de recommandation", async () => {
    vi.stubEnv("OPEN_DATA_TRAVAUX_TIER", "orange");
    const failure = new Error("Échec simulé de recommandation");
    vi.mocked(runRecommendOpenDataCandidates).mockImplementation(async (_cfg, input) => {
      expect(input.travauxTier).toBe("red");
      expect(process.env.OPEN_DATA_TRAVAUX_TIER).toBe("orange");
      throw failure;
    });
    await expect(runGenerateOpenDataBrief(cfg, { mode: "internal", format: "json", travauxTier: "red" })).rejects.toBe(failure);
    expect(process.env.OPEN_DATA_TRAVAUX_TIER).toBe("orange");
  });

  it("Q-R01 — isole les classements de deux briefs concurrents sans modifier l’environnement", async () => {
    vi.stubEnv("OPEN_DATA_TRAVAUX_TIER", undefined);
    const actual = await vi.importActual<typeof import("../src/tools/recommendOpenData.js")>("../src/tools/recommendOpenData.js");
    vi.mocked(runRecommendOpenDataCandidates).mockImplementation(actual.runRecommendOpenDataCandidates);
    const first = deferred<InventoryRunResult>();
    const second = deferred<InventoryRunResult>();
    vi.mocked(runInventoryAllLayers).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const travaux = inventory([row({ serviceKey: "travaux", layerId: 3, visibility: "internal" })]);
    travaux.mode = "internal";
    const firstBrief = runGenerateOpenDataBrief(cfg, { mode: "internal", format: "json", travauxTier: "red" });
    const secondBrief = runGenerateOpenDataBrief(cfg, { mode: "internal", format: "json", travauxTier: "orange" });
    expect(process.env.OPEN_DATA_TRAVAUX_TIER).toBeUndefined();
    first.resolve(structuredClone(travaux));
    const red = await firstBrief;
    expect(red.structured.red).toMatchObject([{ serviceKey: "travaux", layerId: 3 }]);
    expect(red.structured.orange).toEqual([]);
    expect(red.structured.travauxTierApplied).toBe("red");
    expect(process.env.OPEN_DATA_TRAVAUX_TIER).toBeUndefined();
    second.resolve(structuredClone(travaux));
    const orange = await secondBrief;
    expect(orange.structured.orange).toMatchObject([{ serviceKey: "travaux", layerId: 3 }]);
    expect(orange.structured.red).toEqual([]);
    expect(orange.structured.travauxTierApplied).toBe("orange");
    expect(process.env.OPEN_DATA_TRAVAUX_TIER).toBeUndefined();
  });
});

describe("qualité — maturité chatbot", () => {
  it.each([[0.349, "usable_now"], [0.35, "ready"]] as const)(
    "WC : couverture horaire %s au seuil explicite de prudence", (coverageRatio, expectedTier) => {
      const wc = row();
      wc.semanticCoverage.coverageByMapping.scheduleField = {
        field: "horaire", nonNullCount: 1, nullCount: 4, coverageRatio,
      };
      expect(assessChatbotReadiness(wc).tier).toBe(expectedTier);
    },
  );

  it("classe un échantillon échoué comme inconnu et un échantillon interne réussi comme non prêt", () => {
    expect(assessChatbotReadiness(row({ sampleStatus: "failed", sampleError: "Timeout simulé" }))).toMatchObject({
      tier: "unknown_requires_check", checklist: { readableName: false, geometryPresent: false },
    });
    expect(assessChatbotReadiness(row({ visibility: "internal" }))).toMatchObject({
      tier: "not_ready", checklist: { publicData: false },
    });
  });

  it("qualifie la réponse WC et signale horaires, ouverture et PMR faiblement renseignés", async () => {
    const wc = row();
    for (const key of ["scheduleField", "openingField", "pmrField"]) {
      wc.semanticCoverage.coverageByMapping[key] = { field: key, nonNullCount: 0, nullCount: 5, coverageRatio: 0 };
    }
    vi.mocked(runInventoryAllLayers).mockResolvedValue(inventory([wc]));
    const result = await runGenerateChatbotReadinessReport(cfg, {
      mode: "public", format: "json", targets: [{ serviceKey: "equipements", layerId: 5 }],
    });
    expect(result.structured.usableNow).toHaveLength(1);
    expect(result.structured.ready).toEqual([]);
    expect(result.structured.perLayer[0]).toMatchObject({ mustQualifyAnswer: true, tier: "usable_now" });
    expect(result.structured.perLayer[0]?.missingForGoodCitizenAnswer.join(" ")).toMatch(/ouverture.*PMR/);
    expect(result.structured.perLayer[0]?.safeAnswerRules.join(" ")).toContain("horaires ne sont pas garantis");
    expect(result.structured.typicalQuestions).toEqual([...new Set(result.structured.typicalQuestions)]);
  });
});

describe("qualité — plan d’action de couche", () => {
  it("rejette une couche interne demandée en public avant toute lecture", async () => {
    await expect(runGenerateLayerActionPlan(cfg, {
      serviceKey: "travaux", layerId: 3, mode: "public", format: "json",
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(runDescribeLayer).not.toHaveBeenCalled();
    expect(runInventoryAllLayers).not.toHaveBeenCalled();
  });

  it("signale une cible absente de l’inventaire sans produire de rapport partiel", async () => {
    vi.mocked(runInventoryAllLayers).mockResolvedValue(inventory([]));
    await expect(runGenerateLayerActionPlan(cfg, {
      serviceKey: "equipements", layerId: 5, mode: "public", format: "json",
    })).rejects.toThrow("Couche introuvable dans l’inventaire : equipements / 5");
  });

  it("priorise un échec technique et garde le diagnostic distinct des problèmes de données", async () => {
    const failed = row({ sampleStatus: "failed", sampleError: "Timeout simulé", usageStatus: "to_investigate_technically",
      geometryStatus: "unknown", usageWarnings: ["Donnée fictive à vérifier"] });
    failed.fieldValidation.supportsQuery = false;
    failed.fieldValidation.missingFields = ["ANCIEN_CHAMP"];
    vi.mocked(runInventoryAllLayers).mockResolvedValue(inventory([failed]));
    const result = await runGenerateLayerActionPlan(cfg, {
      serviceKey: "equipements", layerId: 5, mode: "public", format: "json", concurrency: 1,
    });
    expect(result.structured.priority).toBe("high");
    expect(result.structured.technicalIssues.join(" ")).toMatch(/Timeout simulé.*Query.*ANCIEN_CHAMP/);
    expect(result.structured.dataQualityIssues).toEqual([]);
    expect(runInventoryAllLayers).toHaveBeenCalledWith(cfg, expect.objectContaining({
      targets: [{ serviceKey: "equipements", layerId: 5 }], concurrency: 1,
    }));
  });

  it("retire les noms sensibles de l’aperçu d’alignement sans modifier le descriptif source", async () => {
    const description = await runDescribeLayer(cfg, "equipements", 5, "public");
    description.fieldAlignment.ignoredFieldsPreview = ["CREATED_DATE", "url_piece_jointe", "PASSWORD", "CHAMP_TECHNIQUE"];
    vi.mocked(runDescribeLayer).mockResolvedValue(description);
    const result = await runGenerateLayerActionPlan(cfg, {
      serviceKey: "equipements", layerId: 5, mode: "public", format: "json",
    });
    expect(result.structured.fieldAlignment.ignoredFieldsPreview).toEqual(["CHAMP_TECHNIQUE"]);
    expect(description.fieldAlignment.ignoredFieldsPreview).toHaveLength(4);
  });
});

describe("qualité — brief dashboard interne", () => {
  it("rejette le mode public avant les deux requêtes travaux", async () => {
    await expect(runGenerateInternalDashboardBrief(cfg, { mode: "public", format: "json" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(runListCurrentWorks).not.toHaveBeenCalled();
    expect(runListLateWorks).not.toHaveBeenCalled();
  });

  it("supprime les PJ et champs de suivi quelle que soit la casse, et plafonne les exemples à quinze", async () => {
    const current = structuredClone(fixture.currentWorks);
    current.travaux = Array.from({ length: 17 }, (_, index) => ({ ...current.travaux[0]!, titre: `Chantier fictif ${index}` }));
    current.stats.totalReturned = 17;
    vi.mocked(runListCurrentWorks).mockResolvedValue(current);
    const result = await runGenerateInternalDashboardBrief(cfg, { mode: "internal", format: "json", date: "2026-12-09" });
    expect(result.structured.travauxEnCours.total).toBe(17);
    expect(result.structured.travauxEnCoursEchantillon).toHaveLength(15);
    expect(result.body).not.toMatch(/agent-fictif|annexe-fictive|created_user|created_date|last_edited|url_pj|url_piece_jointe/i);
    expect(current.travaux[0]).toHaveProperty("CREATED_USER", "agent-fictif-a");
    expect(result.structured.travauxEnCoursEchantillon[0]).toMatchObject({ titre: "Chantier fictif 0", statut_interne: "Anomalie" });
  });

  it("agrège les alertes et transmet une date de référence explicite", async () => {
    const result = await runGenerateInternalDashboardBrief(cfg, { mode: "internal", format: "markdown", date: "2026-12-09" });
    expect(runListCurrentWorks).toHaveBeenCalledWith(cfg, { date: "2026-12-09", limit: 400, includeGeometry: true });
    expect(result.structured).toMatchObject({ dateReference: "2026-12-09", travauxSansGeometrie: 1, travauxTerminesNonConformesHeuristique: 1 });
    expect(result.structured.qualityAlerts.join(" ")).toContain("sans géométrie");
    expect(result.structured.qualityAlerts.join(" ")).toContain("non conforme / anomalie");
    expect(result.body).toContain("# Brief dashboard interne — travaux");
  });

  it("propage un échec du premier agrégat sans interroger les retards", async () => {
    const failure = new Error("Travaux indisponibles (simulation)");
    vi.mocked(runListCurrentWorks).mockRejectedValue(failure);
    await expect(runGenerateInternalDashboardBrief(cfg, { mode: "internal", format: "json" })).rejects.toBe(failure);
    expect(runListLateWorks).not.toHaveBeenCalled();
  });
});
