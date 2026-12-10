import { decodeBase64 } from "./base64.ts";

declare const __PARSER_BASE64__: string;
let compiled: WebAssembly.Module;
export function getParserModule(): WebAssembly.Module {
  return (compiled ??= new WebAssembly.Module(decodeBase64(__PARSER_BASE64__)));
}

export const createWindowWorker = undefined;
