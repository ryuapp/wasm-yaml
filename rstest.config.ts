import { fileURLToPath } from "node:url";
import { defineConfig } from "@rstest/core";

export default defineConfig({
  include: ["tests/**/*_test.ts"],
  resolve: {
    alias: {
      "wasm-yaml$": fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      "#platform$": fileURLToPath(new URL("./src/node-worker.ts", import.meta.url)),
      "./source.js$": fileURLToPath(new URL("./tests/source.ts", import.meta.url)),
    },
  },
  coverage: {
    enabled: true,
    provider: "v8",
    include: ["src/**/*.ts"],
    exclude: ["**/*.d.ts"],
    thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
  },
});
