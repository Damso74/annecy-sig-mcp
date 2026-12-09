import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig({
  files: ["**/*.ts", "eslint.config.js"],
  extends: [js.configs.recommended, tseslint.configs.recommended],
  rules: {
    // Les réponses ArcGIS et doubles de test historiques utilisent des objets dynamiques.
    "@typescript-eslint/no-explicit-any": "off",
    "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
  },
});
