import { YAML } from "./runtime.ts";
import type { ParseOptions } from "./types.ts";

export { YAML };
export { YAMLParseError, YAMLWarning } from "./runtime.ts";
export { stringify } from "./emitter.ts";
export type * from "./types.ts";
export type { DocumentNode, ParseEvent, YAMLDocument } from "./parser.ts";

export function parse(source: string | Uint8Array, options?: ParseOptions) {
  using yaml = new YAML();
  return yaml.parse(source, options);
}

export function parseAll(source: string | Uint8Array, options?: ParseOptions) {
  using yaml = new YAML();
  return yaml.parseAll(source, options);
}

export function parseDocument(
  source: string | Uint8Array,
  options?: Pick<ParseOptions, "version">,
) {
  using yaml = new YAML();
  return yaml.parseDocument(source, options);
}

export function parseAllDocuments(
  source: string | Uint8Array,
  options?: Pick<ParseOptions, "version">,
) {
  using yaml = new YAML();
  return yaml.parseAllDocuments(source, options);
}

export function parseEvents(source: string | Uint8Array, options?: Pick<ParseOptions, "version">) {
  using yaml = new YAML();
  return yaml.parseEvents(source, options);
}
