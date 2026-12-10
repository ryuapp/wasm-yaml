import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@rstest/core";

export default defineConfig({
  include: ["tests/**/*_test.ts"],
  resolve: {
    alias: {
      "wasm-yaml$": fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      "#platform$": fileURLToPath(new URL("./src/node-worker.ts", import.meta.url)),
    },
  },
  source: {
    define: {
      __PARSER_BASE64__: JSON.stringify(
        readFileSync(new URL("./src/parser.wasm", import.meta.url)).toString("base64"),
      ),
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
