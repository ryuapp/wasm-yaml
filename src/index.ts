import { YAML } from "./runtime.ts";
import type { ParseOptions } from "./types.ts";

export { YAML };
export { YAMLParseError, YAMLWarning } from "./runtime.ts";
export { stringify } from "./emitter.ts";
export type {
  CollectionStyle,
  CustomTag,
  MappingTag,
  ParseOptions,
  ScalarStyle,
  ScalarTag,
  ScalarValue,
  Schema,
  SequenceTag,
  StringifyOptions,
  YAMLVersion,
} from "./types.ts";
export type { DocumentNode, ParseEvent, YAMLDocument } from "./parser.ts";

/**
 * Parse a single YAML document into a JavaScript value.
 *
 * @param source - YAML text or encoded bytes. UTF-8, UTF-16 and UTF-32 are supported.
 * @param options - Controls scalar resolution, mapping keys and aliases.
 * @returns The root value, or `null` for an empty stream.
 * @throws {@link YAMLParseError} if the input is invalid or contains multiple documents.
 * @example
 * ```ts
 * const config = parse("port: 8080"); // { port: 8080 }
 * ```
 */
export function parse(source: string | Uint8Array, options?: ParseOptions) {
  using yaml = new YAML();
  return yaml.parse(source, options);
}

/**
 * Parse every document in a YAML stream into JavaScript values in source order.
 *
 * @param source - YAML text or encoded bytes.
 * @param options - Parsing options shared by all documents.
 * @returns One value per document, or an empty array for an empty stream.
 * @example
 * ```ts
 * parseAll("first\n---\nsecond"); // ["first", "second"]
 * ```
 */
export function parseAll(source: string | Uint8Array, options?: ParseOptions) {
  using yaml = new YAML();
  return yaml.parseAll(source, options);
}

/**
 * Open one YAML document for editing while preserving untouched source text.
 *
 * @param source - YAML text or encoded bytes.
 * @param options - YAML version to use when reading and editing the document.
 * @returns An editable document. Call `toString()` to get the updated YAML.
 * @example
 * ```ts
 * const doc = parseDocument("server:\n  port: 80 # HTTP\n");
 * doc.set(["server", "port"], 8080);
 * doc.toString(); // "server:\n  port: 8080 # HTTP\n"
 * ```
 */
export function parseDocument(
  source: string | Uint8Array,
  options?: Pick<ParseOptions, "version">,
) {
  using yaml = new YAML();
  return yaml.parseDocument(source, options);
}

/**
 * Open every document in a YAML stream for independent editing.
 *
 * @param source - YAML text or encoded bytes.
 * @param options - YAML version to use for all documents.
 * @returns Editable documents in source order. Paths are relative to each root.
 */
export function parseAllDocuments(
  source: string | Uint8Array,
  options?: Pick<ParseOptions, "version">,
) {
  using yaml = new YAML();
  return yaml.parseAllDocuments(source, options);
}

/**
 * Scan the complete input and return an iterator over its YAML events.
 * Scalar values are decoded strings. Aliases refer to anchors by name.
 *
 * @param source - YAML text or encoded bytes.
 * @param options - YAML version used for scanning.
 * @returns A single-use iterator with UTF-8 byte offsets.
 * @example
 * ```ts
 * for (const event of parseEvents("port: 80")) {
 *   if (event.type === "scalar") console.log(event.value);
 * }
 * ```
 */
export function parseEvents(source: string | Uint8Array, options?: Pick<ParseOptions, "version">) {
  using yaml = new YAML();
  return yaml.parseEvents(source, options);
}
