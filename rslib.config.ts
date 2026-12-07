import { readFileSync } from "node:fs";
import { defineConfig } from "@rslib/core";

export default defineConfig({
  lib: [{ format: "esm", syntax: "es2024" }],
  source: {
    entry: { index: "./src/index.ts", inline: "./src/inline.ts", edge: "./src/edge.ts" },
    define: {
      __PARSER_BASE64__: JSON.stringify(
        readFileSync(new URL("./src/parser.wasm", import.meta.url)).toString("base64"),
      ),
    },
  },
  output: {
    target: "web",
    externals: {
      "#wasm": "module #wasm",
      "./parser.wasm?module": "module ./parser.wasm?module",
    },
    copy: [{ from: "./src/parser.wasm", to: "parser.wasm" }],
  },
});
