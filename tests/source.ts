import { readFileSync } from "node:fs";

export const parserModule = new WebAssembly.Module(readFileSync("src/parser.wasm"));
