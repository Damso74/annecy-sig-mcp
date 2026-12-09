import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: false,
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/helpers/offlineFetchGuard.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html", "json-summary"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.d.ts",
        "src/contracts/exportJsonSchemas.ts",
        "src/contracts/checkJsonSchemas.ts",
        // Fichier généré, contenu purement déclaratif.
        "src/registry.fields.generated.ts",
      ],
      thresholds: {
        lines: 75,
        statements: 75,
        functions: 70,
        // Vitest 5 compte les branches par remappage AST (2268 vs 1637 sous v3) :
        // 72,87 % sous v3 = 62,12 % sous v5, à code identique. Cliquet recalé.
        branches: 62,
      },
    },
  },
});
