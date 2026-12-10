import { readFileSync } from "node:fs";
import { defineConfig } from "@rslib/core";

export default defineConfig({
  lib: [{ format: "esm", syntax: "es2024" }],
  source: {
    entry: {
      index: "./src/index.ts",
      inline: "./src/inline.ts",
      edge: "./src/edge.ts",
      "node-worker": "./src/node-worker.ts",
      "scan-worker": "./src/scan-worker.ts",
    },
    define: {
      __PARSER_BASE64__: JSON.stringify(
        readFileSync(new URL("./src/parser.wasm", import.meta.url)).toString("base64"),
      ),
    },
  },
  output: {
    target: "web",
    externals: {
      "#platform": "module #platform",
      "node:worker_threads": "module node:worker_threads",
      "node:path": "module node:path",
      "node:module": "module node:module",
      "./parser.wasm?module": "module ./parser.wasm?module",
    },
    copy: [{ from: "./src/parser.wasm", to: "parser.wasm" }],
  },
});
