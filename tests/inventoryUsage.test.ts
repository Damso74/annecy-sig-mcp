import { expect, it } from "vitest";
import { getLayerEntry } from "../src/registry.js";
import { deriveUsageStatus } from "../src/utils/inventoryUsage.js";

type Input = Parameters<typeof deriveUsageStatus>[0];
const entry = getLayerEntry("equipements", 5)!;
const coverage = (ratio: number) => ({ field: "fictif", nonNullCount: ratio * 10, nullCount: (1 - ratio) * 10, coverageRatio: ratio });
const defaults: Input = {
  entry, sampleStatus: "ok", geometryStatus: "present", preliminaryQualityScore: 82, warnings: [],
  fieldValidation: { validFields: [], missingFields: [], ignoredFields: [], objectIdField: null, geometryType: null, supportsQuery: true },
  semanticValidation: { validMappings: {}, invalidMappings: [], missingEssentialMappings: [], warnings: ["Contrôle fictif"] },
  semanticCoverage: { totalFeatures: 10, coverageByMapping: { labelField: coverage(1), addressField: coverage(1) }, warnings: [] },
};

const cases: Array<[string, Partial<Input>, string, string?]> = [
  ["service sans capacité de requête", { fieldValidation: { ...defaults.fieldValidation, supportsQuery: false } }, "to_investigate_technically"],
  ["mapping manquant", { semanticValidation: { ...defaults.semanticValidation, missingEssentialMappings: ["labelField"] } }, "needs_field_mapping"],
  ["champ essentiel invalide", { semanticValidation: { ...defaults.semanticValidation, invalidMappings: [{ key: "labelField", field: "fictif", reason: "absent" }] } }, "needs_field_mapping"],
  ["géométrie obligatoire manquante", { entry: { ...entry, semanticMappings: { geometryRequired: true } }, geometryStatus: "missing" }, "needs_data_cleaning", "Géométrie requise"],
  ["adresse attendue peu renseignée", { semanticCoverage: { ...defaults.semanticCoverage, coverageByMapping: { labelField: coverage(1), addressField: coverage(0.1) } } }, "needs_data_cleaning", "Adresse souvent absente"],
  ["catégorie attendue peu renseignée", { entry: { ...entry, layerId: 6 }, semanticCoverage: { ...defaults.semanticCoverage, coverageByMapping: { labelField: coverage(1), categoryField: coverage(0.1) } } }, "needs_data_cleaning", "Catégorie souvent absente"],
  ["risque de diffusion élevé", { entry: { ...entry, riskLevel: "red" } }, "not_usable"],
  ["score suffisant", { preliminaryQualityScore: 70 }, "usable_now"],
  ["score utilisable avec réserve", { preliminaryQualityScore: 54 }, "usable_with_caution"],
  ["géométrie facultative absente", { entry: { ...entry, semanticMappings: { geometryRequired: false } }, geometryStatus: "missing" }, "usable_with_caution"],
  ["signaux trop faibles", { preliminaryQualityScore: 30 }, "not_usable"],
];

it.each(cases)("attribue le bon statut en cas de %s", (_label, over, status, warning) => {
  const result = deriveUsageStatus({ ...defaults, ...over });
  expect(result.usageStatus).toBe(status);
  expect(result.usageWarnings).toContain("Contrôle fictif");
  if (warning) expect(result.usageWarnings.join(" ")).toContain(warning);
});
