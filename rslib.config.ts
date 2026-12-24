import { defineConfig } from "@rslib/core";
import manifest from "./package.json" with { type: "json" };

export default defineConfig({
  lib: [{ format: "esm", syntax: "es2024" }],
  source: {
    entry: {
      index: "./src/index.ts",
    },
  },
  output: {
    target: "web",
    externals: {
      "./source.js": "module ./source.js",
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
          const {
            name,
            version,
            description,
            license,
            repository,
            type,
            sideEffects,
            engines,
            exports,
          } = manifest;
          const files = ["*.js", "*.d.ts", "parser.wasm"];
          return JSON.stringify(
            {
              name,
              version,
              description,
              license,
              repository,
              type,
              sideEffects,
              engines,
              exports,
              files,
            },
            (_, value: unknown) =>
              typeof value === "string" ? value.replace(/^\.\/dist\//, "./") : value,
            2,
          );
        },
      },
    ],
  },
});
