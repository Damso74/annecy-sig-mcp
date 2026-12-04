import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "../src/config.js";
import { writeReportOutput, type ReportExportMeta } from "../src/utils/reportOutput.js";

const meta: ReportExportMeta = {
  generatedAt: "2026-01-02T03:04:05.001Z", sourceVersion: "test", mode: 'fictif: "public"',
  sampleLimit: 2, concurrency: 1, fast: false, runtimeMs: 42, filters: { note: "ligne 1\nligne 2", ids: [5] },
};
let sandbox: string;
let config: AppConfig;

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "annecy-report-"));
  config = { ...loadConfig(), reportOutputDir: join(sandbox, "reports") };
});
afterEach(() => rm(sandbox, { recursive: true, force: true }));

it("écrit les métadonnées Markdown avec un nom compatible Windows", async () => {
  const output = await writeReportOutput(config, "Résumé de test", "markdown", "# Test", meta);
  expect(basename(output.path)).toBe("resume-de-test-2026-01-02T03-04-05Z.md");
  const text = await readFile(output.path, "utf8");
  expect(text).toContain(`mode: ${JSON.stringify(meta.mode)}\nsampleLimit: 2\nconcurrency: 1\nfast: false`);
  expect(text).toContain(`filters:\n  note: ${JSON.stringify(meta.filters?.note)}\n  ids: [5]\n---\n\n# Test`);
});

it.each([["{\"rows\":2}", { rows: 2 }], ["corps brut", { body: "corps brut" }]] as const)(
  "associe les métadonnées au corps JSON %s", async (body, expected) => {
    const output = await writeReportOutput(config, "test", "json", body, meta);
    expect(JSON.parse(await readFile(output.path, "utf8"))).toEqual({ exportMeta: meta, ...expected });
  },
);

it("conserve le corps d’un export sans métadonnées", async () => {
  const output = await writeReportOutput(config, "test", "markdown", "# Test");
  expect(await readFile(output.path, "utf8")).toBe("# Test");
  expect(Number.isFinite(Date.parse(output.writtenAt))).toBe(true);
});
