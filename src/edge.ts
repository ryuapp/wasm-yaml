import parser from "./parser.wasm?module";
export function getParserModule(): WebAssembly.Module {
  return parser;
}
