import { readFileSync } from "node:fs";
import { defineConfig } from "@rslib/core";
import manifest from "./package.json" with { type: "json" };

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
    copy: [
      { from: "./src/parser.wasm", to: "parser.wasm" },
      "README.md",
      "LICENSE",
      {
        from: "package.json",
        transform() {
          const { name, version, license, repository, type, engines, imports, exports } = manifest;
          const files = ["*.js", "*.d.ts", "parser.wasm"];
          return JSON.stringify(
            { name, version, license, repository, type, engines, imports, exports, files },
            (_, value: unknown) =>
              typeof value === "string" ? value.replace(/^\.\/dist\//, "./") : value,
            2,
          );
        },
      },
    ],
  },
});
