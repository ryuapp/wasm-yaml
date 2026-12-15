import { defineConfig } from "@rslib/core";
import manifest from "./package.json" with { type: "json" };

export default defineConfig({
  lib: [{ format: "esm", syntax: "es2024" }],
  source: {
    entry: {
      index: "./src/index.ts",
      "node-worker": "./src/node-worker.ts",
      "scan-worker": "./src/scan-worker.ts",
    },
  },
  output: {
    target: "web",
    externals: {
      "#platform": "module #platform",
      "./source.js": "module ./source.js",
      "node:worker_threads": "module node:worker_threads",
      "node:path": "module node:path",
      "node:module": "module node:module",
    },
    copy: [
      "src/source.js",
      "src/source.d.ts",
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
