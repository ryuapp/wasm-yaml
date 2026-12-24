import type { ParseOptions, Schema, YAMLVersion } from "./types.ts";
import { parserModule } from "./source.js";
import { encodeBase64 } from "./base64.ts";
import { scalarText } from "./scalar-text.ts";
import {
  checkedTags,
  readTagDirectives,
  resolveLegacyTag,
  resolveTag,
  tagPrefix,
  tagUri,
} from "./tags.ts";
import {
  defaultVersion,
  isLegacy,
  legacyType,
  numberType,
  versionCode,
  versionName,
} from "./versions.ts";
import { streamEvents, YAMLDocument } from "./parser.ts";

const encoder = /*#__PURE__*/ new TextEncoder();
const decoder = /*#__PURE__*/ new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const recordSize = 28;
export const singleLineString = 13;
const plainStringRecord = (singleLineString << 8) | 1;
// Tag-wrapper byte 1, in the same order as $tag-names in parser.wat.
const builtinNames = [
  "",
  "str",
  "null",
  "bool",
  "int",
  "float",
  "binary",
  "timestamp",
  "merge",
  "seq",
  "omap",
  "pairs",
  "map",
  "set",
];
const maxMergeWork = 100_000;
const maxKeyProjectionWork = 4_194_304;
const maxGraphDepth = 256;

export interface ParserExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  records: WebAssembly.Global<"i32">;
  tagDirectives: WebAssembly.Global<"i32">;
  recordCount: WebAssembly.Global<"i32">;
  arenaEnd: WebAssembly.Global<"i32">;
  commentHead: WebAssembly.Global<"i32">;
  version: WebAssembly.Global<"i32">;
  lastAnchor: WebAssembly.Global<"i32">;
  partEnd: WebAssembly.Global<"i32">;
  setPartLimit(limit: number, continuation: number): void;
  reserve(size: number): void;
  invalidCharacter(): number;
  indexText(size: number): number;
  position(): number;
  parse(size: number, schema: number, version: number): number;
  parseStream(size: number, schema: number, capture: number, version: number): number;
}
export function sourcePosition(bytes: ArrayLike<number>, offset: number, version?: YAMLVersion) {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset; i++) {
    if (bytes[i] === 13 || (bytes[i] === 10 && bytes[i - 1] !== 13)) line++;
    if (bytes[i] === 10 || bytes[i] === 13) lineStart = i + 1;
    if (isLegacy(version)) {
      const length =
        bytes[i] === 0xc2 && bytes[i + 1] === 0x85
          ? 2
          : bytes[i] === 0xe2 &&
              bytes[i + 1] === 0x80 &&
              (bytes[i + 2] === 0xa8 || bytes[i + 2] === 0xa9)
            ? 3
            : 0;
      if (length && i + length <= offset) {
        line++;
        lineStart = i + length;
        i += length - 1;
      }
    }
  }
  let column = 1;
  for (let i = lineStart; i < offset; i++) {
    if ((bytes[i] & 0xc0) !== 0x80) column++;
  }
  return { line, column };
}

/** A YAML syntax or resolution failure with its location in the input. */
export class YAMLParseError extends SyntaxError {
  /** Zero-based byte offset of the error in the parser input. */
  readonly byteOffset: number;
  /** One-based line number. */
  readonly line: number;
  /** One-based column counted in Unicode code points. */
  readonly column: number;
  /**
   * Create an error at a byte offset.
   * @param message - Description of the failure.
   * @param bytes - UTF-8 source used to compute the line and column.
   * @param offset - Zero-based byte offset in the source.
   * @param version - Determines which line breaks are recognized.
   */
  constructor(message = "", bytes: ArrayLike<number> = [], offset = 0, version?: YAMLVersion) {
    super(message);
    this.name = "YAMLParseError";
    this.byteOffset = offset;
    const position = sourcePosition(bytes, offset, version);
    this.line = position.line;
    this.column = position.column;
  }
}

/** A YAML warning with the same source coordinates as {@link YAMLParseError}. */
export class YAMLWarning extends YAMLParseError {
  /** Create a warning at the specified byte offset in a UTF-8 source. */
  constructor(message = "", bytes: ArrayLike<number> = [], offset = 0, version?: YAMLVersion) {
    super(message, bytes, offset, version);
    this.name = "YAMLWarning";
  }
}

export function parseOptions(
  options?: ParseOptions,
  fallbackVersion: YAMLVersion = defaultVersion,
) {
  const schema = options?.schema ?? undefined;
  const version = options?.version ?? fallbackVersion;
  versionCode(version);
  const maxAliasCount = options?.maxAliasCount === undefined ? 100 : options.maxAliasCount;
  if (schema !== undefined && schema !== "core" && schema !== "json" && schema !== "failsafe") {
    throw new TypeError("Unknown YAML schema");
  }
  const mappings = options?.mappings === undefined ? "object" : options.mappings;
  if (mappings !== "object" && mappings !== "map") {
    throw new TypeError('mappings must be "object" or "map"');
  }
  const integers = options?.integers === undefined ? "number" : options.integers;
  if (integers !== "number" && integers !== "bigint") {
    throw new TypeError('integers must be "number" or "bigint"');
  }
  if (!Number.isSafeInteger(maxAliasCount) || maxAliasCount < 0) {
    throw new RangeError("maxAliasCount must be a non-negative safe integer");
  }
  const tags = checkedTags(options?.customTags);
  if (options?.mapKey !== undefined && typeof options.mapKey !== "function") {
    throw new TypeError("mapKey must be a function");
  }
  return {
    schema,
    version,
    maxAliasCount,
    mappings,
    uniqueKeys: options?.uniqueKeys !== false,
    integers,
    stringKeys: options?.stringKeys === true,
    merge: options?.merge,
    mapKey: options?.mapKey,
    customTags: tags,
  };
}

export function effectiveSchema(schema: Schema | undefined, version: YAMLVersion) {
  return schema ?? (isLegacy(version) ? "legacy" : "core");
}

export function createParserInstance() {
  return new WebAssembly.Instance(parserModule).exports as ParserExports;
}

// YAML 1.2.2 §5.2 orders UTF-32 signatures before the overlapping UTF-16 ones.
function decodeWideInput(bytes: Uint8Array): string | undefined {
  const [a, b, c, d] = bytes.subarray(0, 4);
  const utf32BE = a === 0 && b === 0 && (c === 0 || (c === 0xfe && d === 0xff));
  const utf32LE = c === 0 && d === 0 && (b === 0 || (a === 0xff && b === 0xfe));
  if (utf32BE || utf32LE) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunks: string[] = [];
    const points: number[] = [];
    for (let i = 0; i < bytes.length; i += 4) {
      if (i + 4 > bytes.length) throw new YAMLParseError("Truncated UTF-32", bytes, i);
      const point = view.getUint32(i, utf32LE);
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
        throw new YAMLParseError("Malformed UTF-32", bytes, i);
      }
      points.push(point);
      if (points.length === 4096) {
        chunks.push(String.fromCodePoint(...points));
        points.length = 0;
      }
    }
    chunks.push(String.fromCodePoint(...points));
    return chunks.join("");
  }
  const utf16BE = (a === 0 && b !== undefined) || (a === 0xfe && b === 0xff);
  const utf16LE = b === 0 || (a === 0xff && b === 0xfe);
  if (!utf16BE && !utf16LE) return undefined;
  try {
    return new TextDecoder(utf16BE ? "utf-16be" : "utf-16le", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
  } catch {
    throw new YAMLParseError("Malformed UTF-16");
  }
}

const maxInputSize = 256 * 1024 * 1024;

function checkInputSize(size: number) {
  if (size > maxInputSize) throw new RangeError("YAML input exceeds 256 MiB");
}

function wasmSchema(schema: Schema | undefined) {
  return schema === "json" ? 1 : schema === "failsafe" ? 2 : schema === undefined ? -1 : 0;
}

function windowLength(source: Uint8Array, offset: number, length: number) {
  while (offset + length < source.length && (source[offset + length] & 0xc0) === 0x80) length++;
  return length;
}

class IncompleteWindow extends Error {}

function decodeInput(bytes: Uint8Array) {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new YAMLParseError("Malformed UTF-8", bytes, validUtf8PrefixLength(bytes));
  }
}

// Bound the backing strings retained by sliced scalars. A non-Latin-1
// character only widens its own page, not the entire input.
const pageShift = 15;
const pageSize = 1 << pageShift;

function decodePages(bytes: Uint8Array) {
  const pages: string[] = [];
  const bases: number[] = [];
  const ascii: boolean[] = [];
  let length = 0;
  let start = 0;
  try {
    for (let cut = 0; cut < bytes.length; cut += pageSize) {
      // Finish any split code point in the preceding page. Preserve the
      // original byte grid so a lookup needs no search for its page.
      const end = cut + windowLength(bytes, cut, Math.min(pageSize, bytes.length - cut));
      const page = decoder.decode(bytes.subarray(start, end));
      pages.push(page);
      // A page following a split code point may start after its byte grid.
      ascii.push(start === cut && page.length === end - start);
      bases.push(length);
      length += page.length;
      start = end;
    }
  } catch {
    throw new YAMLParseError("Malformed UTF-8", bytes, validUtf8PrefixLength(bytes));
  }
  return { pages, bases, ascii, length };
}

type TextPages = ReturnType<typeof decodePages>;

export function scanInput<T extends TextPages = never>(
  parser: ParserExports,
  source: string | Uint8Array,
  version: YAMLVersion,
  schemaCode: number,
  stream: boolean,
  capture: boolean,
  limit = 0,
  continuation = false,
  decode: (bytes: Uint8Array) => string | T = decodeInput,
) {
  let size: number;
  let sourceText: string | T | undefined;
  if (source instanceof Uint8Array) {
    checkInputSize(source.length);
    if (!continuation) source = decodeWideInput(source) ?? source;
  }
  if (typeof source === "string") {
    if (!source.isWellFormed()) {
      let end = 0;
      for (const char of source) {
        if (!char.isWellFormed()) break;
        end += char.length;
      }
      const offset = encoder.encode(source.slice(0, end));
      throw new YAMLParseError("Invalid YAML source character", offset, offset.length, version);
    }
    sourceText = source;
    // A UTF-16 code unit needs at most three UTF-8 bytes.
    const capacity = Math.min(source.length * 3, maxInputSize);
    parser.reserve(capacity);
    const target = new Uint8Array(parser.memory.buffer, 0, capacity);
    const { read, written } = encoder.encodeInto(source, target);
    if (read !== source.length) throw new RangeError("YAML input exceeds 256 MiB");
    size = written;
  } else if (source instanceof Uint8Array) {
    size = source.length;
    parser.reserve(size);
    const buffer = new Uint8Array(parser.memory.buffer, 0, size);
    buffer.set(source);
  } else {
    throw new TypeError("Expected a string or Uint8Array");
  }
  parser.setPartLimit(limit, Number(continuation));
  const baseline = versionCode(version);
  let root;
  try {
    root = stream
      ? parser.parseStream(size, schemaCode, capture ? 1 : 0, baseline)
      : parser.parse(size, schemaCode, baseline);
  } catch (cause) {
    if (!(cause instanceof WebAssembly.RuntimeError)) throw cause;
    if (limit) throw new IncompleteWindow();
    if (sourceText === undefined) decodeInput(new Uint8Array(parser.memory.buffer, 0, size));
    throw new YAMLParseError(
      "Invalid or unsupported YAML",
      new Uint8Array(parser.memory.buffer, 0, size),
      parser.position(),
      versionName(parser.version.value),
    );
  }
  size = parser.partEnd.value || size;
  sourceText ??= decode(new Uint8Array(parser.memory.buffer, 0, size));
  const offsets = size === sourceText.length ? 0 : parser.indexText(size);
  const bytes = new Uint8Array(parser.memory.buffer, 0, size);
  const invalid = parser.invalidCharacter();
  if (invalid < bytes.length)
    throw new YAMLParseError("Invalid YAML source character", bytes, invalid, version);
  return { root, bytes, sourceText, offsets };
}

/**
 * Reuse a Wasm parser instance across multiple calls.
 * Use a `using` declaration to release the instance when leaving its scope.
 *
 * @example
 * ```ts
 * using yaml = new YAML();
 * const first = yaml.parse("port: 80");
 * const second = yaml.parse("port: 443");
 * ```
 */
export class YAML implements Disposable {
  #parser: ParserExports | null = createParserInstance();
  #currentInstance = () => this.#parser;
  #version: YAMLVersion;

  /**
   * Create a Wasm instance with an optional default YAML version.
   * Per-call options override this default.
   */
  constructor(options?: Pick<ParseOptions, "version">) {
    this.#version = options?.version ?? defaultVersion;
    versionCode(this.#version);
  }

  #scan(
    source: string | Uint8Array,
    config: ReturnType<typeof parseOptions>,
    stream: boolean,
    limit = 0,
    continuation = false,
    parser = this.#parser,
  ) {
    if (!parser) throw new TypeError("YAML instance has been disposed");
    const schemaCode = wasmSchema(config.schema);
    const { root, bytes, sourceText, offsets } = scanInput(
      parser,
      source,
      config.version,
      schemaCode,
      stream,
      false,
      limit,
      continuation,
      decodePages,
    );
    const partEnd = parser.partEnd.value;
    // Callbacks must not be able to overwrite records that are still being read.
    if (config.customTags.length || config.mapKey || (partEnd && parser.lastAnchor.value)) {
      const buffer = copyScanBuffer(parser, bytes.length, offsets);
      return {
        root,
        partEnd,
        config,
        bytes: new Uint8Array(buffer, 0, bytes.length),
        offsets,
        sourceText,
        parser: {
          memory: { buffer },
          records: { value: parser.records.value },
          tagDirectives: { value: parser.tagDirectives.value },
        },
      };
    }
    return { root, config, parser, bytes, sourceText, offsets, partEnd };
  }

  /**
   * Scan the entire input and iterate over a snapshot of its events.
   * The iterator remains valid after another parse or disposal of this instance.
   */
  parseEvents(source: string | Uint8Array, options?: Pick<ParseOptions, "version">) {
    const version = options?.version ?? this.#version;
    if (!this.#parser) throw new TypeError("YAML instance has been disposed");
    const parser = this.#parser;
    const { root, bytes, sourceText, offsets } = scanInput(parser, source, version, -1, true, true);
    const buffer = copyScanBuffer(parser, bytes.length, offsets);
    return streamEvents(
      root,
      recordReader(parser, buffer),
      new Uint8Array(buffer, 0, bytes.length),
      createTextReader(buffer, offsets, sourceText),
      version,
    );
  }

  /** Open one editable document that preserves comments and untouched formatting. */
  parseDocument(
    source: string | Uint8Array,
    options?: Pick<ParseOptions, "version">,
  ): YAMLDocument {
    if (!this.#parser) throw new TypeError("YAML instance has been disposed");
    return new YAMLDocument(source, options?.version ?? this.#version, this.#currentInstance);
  }

  /** Open independently editable documents in source order. */
  parseAllDocuments(
    source: string | Uint8Array,
    options?: Pick<ParseOptions, "version">,
  ): YAMLDocument[] {
    const parser = this.#parser;
    if (!parser) throw new TypeError("YAML instance has been disposed");
    const version = options?.version ?? this.#version;
    const { root, bytes, sourceText } = scanInput(parser, source, version, -1, true, true);
    const read = recordReader(parser);
    const documents: YAMLDocument[] = [];
    let start = 0;
    for (let doc = read(root, 12); doc; doc = read(doc, 16)) {
      const range = read(read(doc, 12), 16);
      const end = read(range, 8);
      const text =
        start === 0 && end === bytes.length
          ? sourceText
          : decoder.decode(bytes.subarray(start, end));
      documents.push(new YAMLDocument(text, version, this.#currentInstance, true));
      start = end;
    }
    return documents;
  }

  /**
   * Parse YAML text or encoded bytes into a JavaScript value.
   * An empty stream returns `null`. Use `parseAll()` for multiple documents.
   */
  parse(source: string | Uint8Array, options?: ParseOptions): unknown {
    const settings = parseOptions(options, this.#version);
    if (source instanceof Uint8Array && source.length > 2 * mappingWindowSize) {
      // Encoding is detected at the start of the stream. Wide inputs follow the
      // existing transcoding route, so continuation bytes are always UTF-8.
      const [a, b] = source;
      if (a && b && a !== 0xff && a !== 0xfe) return this.#parseWindows(source, settings);
    }
    const { root, config, parser, bytes, sourceText, offsets } = this.#scan(
      source,
      settings,
      false,
    );
    if (root === 0) return null;
    return materialize(
      recordReader(parser),
      bytes,
      createTextReader(bytes.buffer, offsets, sourceText),
      root,
      config,
      parser.tagDirectives.value,
    );
  }

  #parseWindows(source: Uint8Array, settings: ReturnType<typeof parseOptions>): unknown {
    const instance = this.#parser;
    // User resolvers may mutate their input or reuse/dispose this YAML instance.
    if (settings.customTags.length || settings.mapKey) source = new Uint8Array(source);

    const state = new MappingStream();
    let offset = 0;
    for (;;) {
      const header = state.header;
      const prefix = header?.length ?? 0;
      let length = Math.min(2 * mappingWindowSize, source.length - offset);
      for (;;) {
        length = windowLength(source, offset, length);
        const more = offset + length < source.length;
        const slice = source.subarray(offset, offset + length);
        let input = slice;
        if (header) {
          input = new Uint8Array(prefix + length);
          input.set(header);
          input.set(slice, prefix);
        }
        try {
          const scan = this.#scan(
            input,
            settings,
            false,
            more ? prefix + mappingWindowSize : 0,
            offset > 0,
            instance,
          );
          const { root, parser, bytes, offsets, sourceText, config, partEnd } = scan;
          if (!more || partEnd) {
            const read = recordReader(parser);
            if (offset && ((read(root) & 255) !== 5 || read(root, 8) & 1)) {
              throw new YAMLParseError(
                "Expected a block mapping entry",
                bytes,
                prefix,
                config.version,
              );
            }
            if (!root) return null;
            state.more = Boolean(partEnd);
            const result = materialize(
              read,
              bytes,
              createTextReader(bytes.buffer, offsets, sourceText),
              root,
              config,
              parser.tagDirectives.value,
              undefined,
              state,
            );
            if (!partEnd) return result;
            offset += partEnd - prefix;
            break;
          }
        } catch (error) {
          if (!(error instanceof IncompleteWindow)) {
            if (offset && error instanceof YAMLParseError) {
              throw new YAMLParseError(
                error.message,
                source,
                offset + Math.max(0, error.byteOffset - prefix),
                settings.version,
              );
            }
            throw error;
          }
        }
        // The next complete mapping entry may be larger than the initial window.
        checkInputSize(length + prefix + 1);
        length = Math.min(length * 2, maxInputSize - prefix, source.length - offset);
      }
    }
  }

  /** Parse a stream of YAML text or encoded bytes into one JavaScript value per document. */
  parseAll(source: string | Uint8Array, options?: ParseOptions): unknown[] {
    const { root, config, parser, bytes, sourceText, offsets } = this.#scan(
      source,
      parseOptions(options, this.#version),
      true,
    );
    const read = recordReader(parser);
    const documents = [];
    for (let doc = read(root, 12); doc; doc = read(doc, 16)) {
      documents.push(
        materialize(
          read,
          bytes,
          createTextReader(bytes.buffer, offsets, sourceText),
          read(doc, 12),
          config,
          read(doc, 20),
        ),
      );
    }
    return documents;
  }

  /** Release the Wasm instance. Subsequent parsing calls throw a TypeError. */
  [Symbol.dispose]() {
    this.#parser = null;
  }
}

/** Byte length of the well-formed UTF-8 prefix. */
export function validUtf8PrefixLength(bytes: Uint8Array) {
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i];
    if (lead < 0x80) {
      i++;
      continue;
    }
    if (lead < 0xc2 || lead > 0xf4) return i;
    const length = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (i + length > bytes.length) return i;
    const second = bytes[i + 1];
    if (
      (lead === 0xe0 && second < 0xa0) ||
      (lead === 0xed && second >= 0xa0) ||
      (lead === 0xf0 && second < 0x90) ||
      (lead === 0xf4 && second >= 0x90)
    )
      return i;
    for (let offset = 1; offset < length; offset++) {
      if ((bytes[i + offset] & 0xc0) !== 0x80) return i;
    }
    i += length;
  }
  return bytes.length;
}

export function plainType(text: string, schema: Schema | "legacy") {
  if (schema === "legacy") return legacyType(text);
  if (schema === "failsafe") return "str";
  if (schema === "core") {
    switch (text) {
      case "":
      case "~":
      case "null":
      case "Null":
      case "NULL":
        return "null";
      case "true":
      case "True":
      case "TRUE":
      case "false":
      case "False":
      case "FALSE":
        return "bool";
    }
    const first = text.charCodeAt(0);
    if ((first >= 48 && first <= 57) || first === 43 || first === 45 || first === 46) {
      return numberType(text, schema) ?? "str";
    }
    return "str";
  }
  if (!text || text === "null") return "null";
  if (text === "true" || text === "false") return "bool";
  return numberType(text, schema);
}

export function createStringOffset(buffer: ArrayBuffer, offsets: number) {
  const index = new DataView(buffer, offsets);
  return (pos: number) => {
    const block = (pos >>> 5) * 8;
    const preceding = index.getUint32(block, true);
    // Count only the correction bits strictly before the position in this block.
    let mask = index.getUint32(block + 4, true) & ((1 << (pos & 31)) - 1);
    if (!mask) return pos - preceding;
    mask -= (mask >>> 1) & 0x55555555;
    mask = (mask & 0x33333333) + ((mask >>> 2) & 0x33333333);
    const count = Math.imul((mask + (mask >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
    return pos - preceding - count;
  };
}

export function createTextReader(
  buffer: ArrayBuffer,
  offsets: number,
  sourceText: string | TextPages,
) {
  if (typeof sourceText !== "string") {
    const { pages, bases, ascii } = sourceText;
    const offset = offsets ? createStringOffset(buffer, offsets) : (pos: number) => pos;
    return (start: number, end: number) => {
      if (start === end) return "";
      const first = start >>> pageShift;
      const last = (end - 1) >>> pageShift;
      if (first === last && ascii[first]) {
        const base = first << pageShift;
        return pages[first].slice(start - base, end - base);
      }
      const left = offset(start) - bases[first];
      const right = offset(end) - bases[last];
      if (first === last) return pages[first].slice(left, right);
      let result = pages[first].slice(left);
      for (let i = first + 1; i < last; i++) result += pages[i];
      return result + pages[last].slice(0, right);
    };
  }
  if (!offsets) return (start: number, end: number) => sourceText.slice(start, end);
  const stringOffset = createStringOffset(buffer, offsets);
  return (start: number, end: number) => sourceText.slice(stringOffset(start), stringOffset(end));
}

export function copyScanBuffer(parser: ParserExports, size: number, offsets: number) {
  return parser.memory.buffer.slice(
    0,
    offsets ? offsets + ((size >>> 5) + 1) * 8 : parser.arenaEnd.value,
  );
}

export function recordReader(
  parser: { memory: { buffer: ArrayBuffer }; records: { value: number } },
  buffer = parser.memory.buffer,
) {
  const records = new DataView(buffer, parser.records.value);
  const read = (id: number, offset = 0) => records.getUint32(id * recordSize + offset, true);
  read.records = records;
  return read;
}

/** A physical child slot, independent of the resolved mapping key. */
export class ChildSlot {
  constructor(readonly index: number) {}
}
export type NodePath = readonly (string | number | ChildSlot)[];

export interface PathReader {
  readText: ReturnType<typeof createTextReader>;
  childIds(id: number, through: number): readonly number[];
}

// The parser has validated each group and removed digit separators.
function sexagesimalInteger(digits: string, bigint: boolean) {
  const first = digits.indexOf(":");
  // A nonzero leading group followed by 174 groups is at least 60^174.
  // A leading group with 310 decimal digits also exceeds Number.MAX_VALUE.
  if (!bigint && first > 309) return Infinity;
  let groups = 1;
  for (let i = first; i !== -1; i = digits.indexOf(":", i + 1)) {
    groups++;
    if (!bigint && groups > 174) return Infinity;
  }

  // Combine similarly sized integers instead of multiplying an ever-growing
  // prefix by 60 for every group. Round only once, after the exact conversion.
  let cursor = 0;
  function read(count: number): bigint {
    if (count <= 8) {
      let value = 0n;
      for (let i = 0; i < count; i++) {
        const end = digits.indexOf(":", cursor);
        value = value * 60n + BigInt(digits.slice(cursor, end === -1 ? digits.length : end));
        cursor = end + 1;
      }
      return value;
    }
    const right = Math.floor(count / 2);
    return read(count - right) * 60n ** BigInt(right) + read(right);
  }
  return read(groups);
}

function stringKey(key: unknown): string {
  // oxlint-disable-next-line typescript/no-base-to-string -- Object mapping keys use JavaScript string coercion.
  return String(key);
}

// Prefer the actual scalar key over a projected object property (e.g. null -> "").
// Source edits and value reads must select the same entry regardless of key order.
export function findMappingKey(
  first: number,
  read: ReturnType<typeof recordReader>,
  name: string | number,
  resolve: (id: number) => unknown,
) {
  let projected = 0;
  for (let id = first; id; id = read(read(id, 16), 16)) {
    const key = resolve(id);
    if (key === name || (Number.isNaN(key) && Number.isNaN(name))) return id;
    if (!projected && key !== undefined && typeof key !== "number" && typeof key !== "string") {
      const property =
        key === null
          ? ""
          : typeof key === "object" && !Array.isArray(key)
            ? JSON.stringify(key)
            : stringKey(key);
      if (property === name) projected = id;
    }
  }
  return projected;
}

type ReadRecord = ReturnType<typeof recordReader>;

export function builtinTag(id: number, read: ReadRecord) {
  while ((read(id) & 255) === 8) id = read(id, 12);
  if ((read(id) & 255) === 10) return builtinNames[(read(id) >>> 8) & 255];
}

export function anchorDefinition(target: number, read: ReadRecord) {
  let previous = target - 1;
  while (previous && (read(previous) & 255) === 15) previous--;
  return previous && (read(previous) & 255) === 10 && read(previous, 12) === target
    ? previous
    : target;
}

export function isMergeKey(
  id: number,
  read: ReadRecord,
  content: (id: number, kind: number) => string,
) {
  while ((read(id) & 255) === 8) id = read(id, 12);
  return (read(id) & 255) === 1 ? content(id, 1) === "<<" : builtinTag(id, read) === "merge";
}

// An ordered map is stored as a sequence. The sequence item owns the entry,
// while its inner mapping owns the value. A bare key has an implicit null value.
export function findOrderedEntry(
  sequence: number,
  name: string | number,
  read: ReadRecord,
  resolveEntry: (item: number) => { id: number; prefix?: string },
  resolveKey: (key: number, prefix?: string) => unknown,
  fail: (id: number, message: string) => never,
) {
  for (let item = read(sequence, 12); item; item = read(item, 16)) {
    const entry = resolveEntry(item);
    const mapping = (read(entry.id) & 255) === 5;
    const key = mapping ? read(entry.id, 12) : item;
    const value = mapping ? read(key, 16) : 0;
    if (mapping && (!key || read(value, 16))) fail(item, "Expected one key per YAML ordered entry");
    const resolved = resolveKey(key, entry.prefix);
    if (resolved === name || (Number.isNaN(resolved) && Number.isNaN(name)))
      return { item, entry, key, value };
  }
}

const mappingWindowSize = 4 * 1024 * 1024;

interface SavedAnchor {
  value: unknown;
  count: number;
  weight(): number;
  signature(): number;
  asKey(): string;
  ordered(): { identity: number; key: unknown; mapping: boolean; pairValue?: unknown };
}

class MappingStream {
  anchors = new Map<string, SavedAnchor>();
  interned = new Map<string, number>();
  header?: Uint8Array;
  output?: Record<string, unknown> | Map<unknown, unknown>;
  projected?: Map<unknown, number>;
  canonical?: Map<number, unknown>;
  customKeys?: Set<unknown>;
  explicitKeys?: Set<unknown>;
  orderedCollections?: WeakSet<object>;
  mergeWork = 0;
  keyProjectionWork = 0;
  more = false;
}

export function materialize(
  read: ReturnType<typeof recordReader>,
  input: Uint8Array,
  text: (start: number, end: number) => string,
  root: number,
  options: ReturnType<typeof parseOptions>,
  directives: number,
  selection?: { raw: number; taggedParents?: readonly number[]; parent: number; slot: boolean },
  stream?: MappingStream,
) {
  const {
    version,
    maxAliasCount: aliasLimit,
    mappings,
    uniqueKeys,
    integers,
    stringKeys,
    mapKey,
    customTags,
  } = options;
  const useMap = mappings === "map";
  const intAsBigInt = integers === "bigint";
  const legacy = isLegacy(version);
  const merge = options.merge ?? legacy;
  const { records } = read;
  const kind = (id: number) => records.getUint8(id * recordSize);
  const child = (id: number) => records.getUint32(id * recordSize + 12, true);
  const next = (id: number) => records.getUint32(id * recordSize + 16, true);
  const fail: (id: number, message: string) => never = (id, message) => {
    throw new YAMLParseError(message, input, read(id, kind(id) === 9 ? 8 : 4), version);
  };
  const anchored = new Map<number, unknown>();
  const taggedScalars: { type: string; content: string; descriptor: number }[] = [];
  const arena = new DataView(input.buffer, input.byteOffset);
  // Keep repeated plain keys local to this scan. Small inputs rarely amortize
  // the table, and a selected subtree may contain only a single scalar.
  const keyRecords = !selection && input.length >= 16384 ? new Uint32Array(512) : undefined;
  const keyStrings: string[] = [];

  function plainKey(id: number) {
    const start = read(id, 4);
    const end = read(id, 8);
    if (!keyRecords) return text(start, end);
    const length = end - start;
    const slot = (length * 131 + input[start] * 31 + input[end - 1]) & (keyRecords.length - 1);
    const previous = keyRecords[slot];
    if (previous) {
      // The hash only selects a candidate. Compare all bytes before reusing it.
      const prior = read(previous, 4);
      if (read(previous, 8) - prior === length) {
        let i = 0;
        while (i + 4 <= length && arena.getUint32(prior + i) === arena.getUint32(start + i)) i += 4;
        while (i < length && input[prior + i] === input[start + i]) i++;
        if (i === length) return keyStrings[slot];
      }
    }
    const key = text(start, end);
    keyRecords[slot] = id;
    keyStrings[slot] = key;
    return key;
  }
  const signatures: number[] = [];
  const interned = stream?.interned ?? new Map<string, number>();
  const aliasCounts: number[] = [];
  const aliasWeights: number[] = [];
  let orderedCollections = stream?.orderedCollections;
  let bigintKeyLengths: Map<bigint, number> | undefined;
  let mergeWork = stream?.mergeWork ?? 0;
  let keyProjectionWork = stream?.keyProjectionWork ?? 0;

  const declaredHandles = directives ? readTagDirectives(directives, read, text, fail) : undefined;
  if (stream?.more && declaredHandles && !stream.header) {
    const declarations = Array.from(
      declaredHandles,
      ([handle, prefix]) => "%TAG " + handle + " " + prefix,
    );
    stream.header = encoder.encode(declarations.join("\n") + "\n---\n");
  }

  const tagToken = (id: number) => text(read(id, 4), read(id, 8));
  const contentOf = (id: number, tag: number) => {
    const onError = (message: string) => fail(id, message);
    return scalarText(id, tag, read, text, input, onError);
  };

  function plainCode(id: number) {
    const code = read(id) >>> 8;
    return code === 14 ? arena.getUint32(read(id, 20), true) : code;
  }

  function typeOf(id: number, tag: number) {
    if (tag !== 1) return "str";
    switch (plainCode(id)) {
      case 2:
        return "null";
      case 3:
      case 4:
        return "bool";
      case 5:
      case 8:
      case 12:
      case 24:
        return "int";
      case 6:
      case 9:
      case 10:
      case 11:
      case 25:
        return "float";
      case 15:
        return "timestamp";
      default:
        return "str";
    }
  }

  function numberPayload(start: number, end: number, integer: boolean, bigint: boolean) {
    const negative = arena.getUint8(start);
    const radix = arena.getUint8(start + 1);
    const digits = decoder.decode(
      new Uint8Array(input.buffer, input.byteOffset + start + 2, end - start - 2),
    );
    if (integer) {
      let magnitude;
      if (radix === 60) {
        magnitude = sexagesimalInteger(digits, bigint);
      } else {
        const prefix = radix === 16 ? "0x" : radix === 8 ? "0o" : radix === 2 ? "0b" : "";
        magnitude = BigInt(prefix + digits);
      }
      if (bigint) return negative ? -magnitude : magnitude;
      return negative ? -Number(magnitude) : Number(magnitude);
    }
    const value =
      radix === 60
        ? digits.split(":").reduce((n, digit) => n * 60 + Number(digit), 0)
        : Number(digits);
    return negative ? -value : value;
  }

  function plainValue(id: number, asBigInt: boolean) {
    const code = plainCode(id);
    const payload = (offset: number) =>
      read(id) >>> 8 === 14 ? arena.getUint32(read(id, 20) + offset, true) : read(id, offset);
    switch (code) {
      case singleLineString:
        return text(read(id, 4), read(id, 8));
      case 1:
        return contentOf(id, 1);
      case 2:
        return null;
      case 3:
        return false;
      case 4:
        return true;
      case 5: {
        const number = (payload(20) | 0) * 0x100000000 + payload(12);
        return asBigInt ? BigInt(number) : number;
      }
      case 6:
        return Number(contentOf(id, 1));
      case 7:
        return fail(id, "Scalar does not match the YAML JSON schema");
      case 8:
        return asBigInt ? BigInt(contentOf(id, 1)) : Number(contentOf(id, 1));
      case 9:
        return NaN;
      case 10:
        return Infinity;
      case 11:
        return -Infinity;
      case 12:
        return asBigInt ? 0n : -0;
      case 15: {
        const millis = (payload(20) | 0) * 0x100000000 + payload(12);
        return new Date(millis);
      }
      case 24:
        return numberPayload(payload(12), payload(20), true, asBigInt);
      case 25:
        return numberPayload(payload(12), payload(20), false, false);
    }
  }

  function checkGraphDepth(id: number, depth: number, message: string) {
    if (depth > maxGraphDepth) fail(id, message);
  }

  let externalRefs: Map<number, SavedAnchor>;
  function external(id: number) {
    externalRefs ??= new Map();
    let entry = externalRefs.get(id);
    if (!entry) {
      const name = text(read(id, 8), read(id, 20));
      entry = stream?.anchors.get(name);
      if (!entry) return fail(id, "Unknown YAML alias: " + name);
      externalRefs.set(id, entry);
    }
    return entry;
  }

  function signature(id: number, active = new Set<number>()): number {
    if (signatures[id] !== undefined) return signatures[id];
    const tag = kind(id);
    if (tag === 9 && !read(id, 4)) return external(id).signature();
    if (active.has(id)) fail(id, "Cyclic mapping keys are unsupported");
    checkGraphDepth(id, active.size + 1, "YAML mapping key depth limit exceeded");
    active.add(id);
    let result;
    if (tag === 8 || tag === 9 || tag === 10) {
      result = signature(tag === 9 ? read(id, 4) : child(id), active);
    } else if (tag === 4 || tag === 5) {
      const entries = [];
      for (let node = child(id); node; node = next(node)) {
        const key = signature(node, active);
        if (tag === 5) {
          node = next(node);
          entries.push(JSON.stringify([key, signature(node, active)]));
        } else {
          entries.push(key);
        }
      }
      if (tag === 5) entries.sort((a, b) => Number(a > b) - Number(a < b));
      result = JSON.stringify([tag, entries]);
    } else {
      const tagged = taggedScalars[id];
      const content = tagged ? tagged.content : contentOf(id, tag);
      const type = tagged ? tagged.type : typeOf(id, tag);
      const resolved = tagged?.descriptor
        ? taggedValue(tagged.descriptor, type, content, true, id)
        : tagged
          ? content
          : tag === 1
            ? plainValue(id, true)
            : content;
      result =
        type +
        ":" +
        (resolved instanceof Date
          ? resolved.toISOString()
          : resolved instanceof Uint8Array
            ? encodeBase64(resolved)
            : String(resolved));
    }
    active.delete(id);
    if (typeof result === "string") {
      if (!interned.has(result)) interned.set(result, interned.size);
      result = interned.get(result)!;
    }
    return (signatures[id] = result);
  }

  function aliasWeight(id: number, active = new Set<number>()): number {
    if (aliasWeights[id] !== undefined) return aliasWeights[id];
    if (active.has(id)) return 1;
    checkGraphDepth(id, active.size + 1, "YAML alias depth limit exceeded");
    active.add(id);
    const tag = kind(id);
    let weight = 1;
    if (tag === 9) {
      const target = read(id, 4);
      weight = target
        ? (aliasCounts[target] ?? 1) * aliasWeight(target, active)
        : external(id).count * external(id).weight();
    } else if (tag === 4 || tag === 5 || tag === 8 || tag === 10) {
      for (let node = child(id); node; node = next(node)) {
        weight = Math.max(weight, aliasWeight(node, active));
      }
    }
    active.delete(id);
    return (aliasWeights[id] = weight);
  }

  function bareNode(id: number) {
    while (kind(id) === 8 || kind(id) === 10 || kind(id) === 9) {
      id = kind(id) === 9 ? read(id, 4) : child(id);
    }
    return id;
  }

  type Mapping = Record<string, unknown> | Map<unknown, unknown>;
  const has = (mapping: Mapping, key: unknown) =>
    mapping instanceof Map ? mapping.has(key) : Object.hasOwn(mapping, stringKey(key));
  function setProperty(mapping: Record<string, unknown>, key: string, value: unknown) {
    if (key === "__proto__") {
      Object.defineProperty(mapping, key, {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } else mapping[key] = value;
  }
  function set(mapping: Mapping, key: unknown, value: unknown) {
    if (mapping instanceof Map) mapping.set(key, value);
    else setProperty(mapping, stringKey(key), value);
  }
  function chargeMerge(id: number, units = 1) {
    mergeWork += units;
    if (mergeWork > maxMergeWork) fail(id, "YAML merge work limit exceeded");
  }

  function mergeInto(mapping: Mapping, source: unknown, id: number) {
    if (orderedCollections?.has(Object(source))) fail(id, "Merge sources must be YAML mappings");
    const sources = Array.isArray(source) ? source : [source];
    for (const item of sources) {
      if (
        item === null ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        item instanceof Set ||
        item instanceof Uint8Array ||
        item instanceof Date ||
        orderedCollections?.has(item)
      ) {
        fail(id, "Merge sources must be YAML mappings");
      }
      // Empty mappings still cost one visit, even when they contribute no keys.
      chargeMerge(id);
      if (item instanceof Map) {
        chargeMerge(id, item.size);
        for (const [key, value] of item) {
          if (!has(mapping, key)) set(mapping, key, value);
        }
      } else {
        for (const key in item) {
          if (!Object.hasOwn(item, key)) continue;
          chargeMerge(id);
          if (!has(mapping, key)) set(mapping, key, item[key]);
        }
      }
    }
  }

  // Bound the traversal before native coercion can expand shared references into text.
  function measureKeyProjection(value: unknown, id: number, json: boolean, depth = 0) {
    let units = 1;
    if (typeof value === "string") units += value.length;
    else if (typeof value === "number") units += 24;
    else if (typeof value === "boolean") units += 5;
    else if (typeof value === "bigint" && !json) {
      bigintKeyLengths ??= new Map();
      let length = bigintKeyLengths.get(value);
      if (length === undefined) {
        length = String(value).length;
        bigintKeyLengths.set(value, length);
      }
      units += length;
    }
    keyProjectionWork += units;
    if (keyProjectionWork > maxKeyProjectionWork || depth > maxGraphDepth) {
      fail(id, "YAML mapping key projection limit exceeded");
    }
    if (Array.isArray(value)) {
      for (const element of value) measureKeyProjection(element, id, json, depth + 1);
    } else if (json && value !== null && typeof value === "object" && !(value instanceof Date)) {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        measureKeyProjection(key, id, json, depth + 1);
        measureKeyProjection(Reflect.get(value, key), id, json, depth + 1);
      }
    }
  }

  function properties(id: number, prefix?: string) {
    let tag = kind(id);
    let anchor = 0;
    let explicit;
    let descriptor = 0;
    while (tag === 8 || tag === 10) {
      if (tag === 8) anchor = id;
      else if (read(id, 20)) {
        descriptor = read(id, 20);
        explicit = tagPrefix + builtinNames[(read(id) >>> 8) & 255];
        if (version === "1.0") {
          const token = tagToken(id);
          const caret = token.indexOf("^");
          if (caret > 1) prefix = token.slice(1, caret);
        }
      } else if (version === "1.0") {
        const resolved = resolveLegacyTag(tagToken(id), prefix, (message) => fail(id, message));
        explicit = resolved.tag;
        prefix = resolved.prefix;
      } else explicit = resolveTag(tagToken(id), declaredHandles, (message) => fail(id, message));
      id = child(id);
      tag = kind(id);
    }
    return { id, tag, explicit, prefix, anchor, descriptor };
  }

  function checkKind(node: ReturnType<typeof properties>) {
    if (!node.descriptor) return;
    switch (arena.getUint32(node.descriptor, true)) {
      case 21:
        fail(node.id, "Expected a sequence for this YAML tag");
        break;
      case 22:
        fail(node.id, "Expected a mapping for this YAML tag");
        break;
      case 23:
        fail(node.id, "Expected a scalar for this YAML tag");
    }
  }

  function taggedValue(ptr: number, type: string, content: string, bigint: boolean, id: number) {
    const code = arena.getUint32(ptr, true);
    const integer = () =>
      arena.getInt32(ptr + 20, true) * 0x100000000 + arena.getUint32(ptr + 12, true);
    switch (code) {
      case 1:
        return content;
      case 2:
        return null;
      case 3:
        return false;
      case 4:
        return true;
      case 5:
        return bigint && type === "int" ? BigInt(integer()) : integer();
      case 6:
        return Number(content);
      case 8:
        return bigint && type === "int" ? BigInt(content) : Number(content);
      case 9:
        return NaN;
      case 10:
        return Infinity;
      case 11:
        return -Infinity;
      case 12:
        return bigint && type === "int" ? 0n : -0;
      case 15:
        return new Date(integer());
      case 16: {
        const start = arena.getUint32(ptr + 4, true);
        const end = arena.getUint32(ptr + 8, true);
        return new Uint8Array(input.buffer, input.byteOffset + start, end - start).slice();
      }
      case 17:
        return fail(id, "Invalid YAML binary data");
      case 24:
        return numberPayload(
          arena.getUint32(ptr + 12, true),
          arena.getUint32(ptr + 20, true),
          type === "int",
          bigint,
        );
      case 25:
        return numberPayload(
          arena.getUint32(ptr + 12, true),
          arena.getUint32(ptr + 20, true),
          false,
          false,
        );
      default:
        return fail(id, "Value does not match its explicit YAML tag");
    }
  }

  function aliasTarget(id: number) {
    const target = read(id, 4);
    const count = (aliasCounts[target] = (aliasCounts[target] ?? 1) + 1);
    // Count nested alias expansion as well as direct uses.
    if ((count - 1) * aliasWeight(target) > aliasLimit) fail(id, "Alias limit exceeded");
    return target;
  }

  type Ref = { id: number; prefix?: string };
  let definitions: Map<number, Ref>;
  function definition(target: number): Ref {
    // An anchor may be inside a tag wrapper. YAML 1.0 tags may also
    // inherit a namespace from an ancestor at the definition site.
    if (version !== "1.0") {
      return { id: anchorDefinition(target, read) };
    }
    if (!definitions) {
      definitions = new Map();
      index(root);
    }
    return definitions.get(target)!;

    function index(raw: number, prefix?: string) {
      const node = properties(raw, prefix);
      if (node.anchor) definitions.set(node.anchor, { id: raw, prefix });
      if (node.tag === 4 || node.tag === 5)
        for (let item = child(node.id); item; item = next(item)) index(item, node.prefix);
    }
  }

  let aliasDepth = 0;
  // A selected child may refer back to an ancestor which contains that same child.
  const selectedCollections = selection ? new Map() : undefined;
  function orderedEntries(
    id: number,
    anchor: number,
    prefix: string | undefined,
    ordered: boolean,
  ) {
    const result: Map<unknown, unknown> | unknown[] = ordered ? new Map() : [];
    selectedCollections?.set(id, result);
    (orderedCollections ??= new WeakSet()).add(result);
    if (stream) stream.orderedCollections = orderedCollections;
    const keys = ordered ? new Set() : undefined;
    if (anchor) anchored.set(anchor, result);
    for (let node = child(id); node; node = next(node)) {
      if (kind(node) === 9 && !read(node, 4)) {
        const resolved = value(node, false, prefix);
        const item = external(node).ordered();
        if (result instanceof Map) {
          if (keys!.has(item.identity)) fail(node, "Duplicate YAML ordered mapping key");
          keys!.add(item.identity);
          result.set(item.key, item.mapping ? item.pairValue : null);
        } else if (item.mapping) result.push(resolved);
        else {
          const pair = useMap ? new Map() : {};
          set(pair, useMap ? item.key : stringKey(item.key ?? ""), null);
          result.push(pair);
        }
        continue;
      }
      const bare = bareNode(node);
      const itemKind = kind(bare);
      let keyId = node;
      let key;
      let itemValue;
      let entry;
      if (itemKind === 5) {
        keyId = child(bare);
        if (!keyId || next(next(keyId))) fail(node, "Expected one key per YAML ordered entry");
        entry = value(node, false, prefix, ordered);
        const pair =
          entry instanceof Map
            ? entry.entries().next().value
            : Object.entries(entry as Record<string, unknown>)[0];
        if (!pair) fail(node, "Expected one key per YAML ordered entry");
        [key, itemValue] = pair;
        if (ordered && !(entry instanceof Map)) key = value(keyId, stringKeys, prefix);
      } else {
        if (itemKind !== 1 && itemKind !== 2 && itemKind !== 3 && itemKind !== 6) {
          fail(node, "Expected a scalar or a mapping with one key");
        }
        key = value(node, stringKeys, prefix);
        itemValue = null;
        if (!ordered) {
          entry = useMap ? new Map() : {};
          set(entry, useMap ? key : stringKey(key ?? ""), itemValue);
        }
      }
      if (result instanceof Map) {
        const identity = signature(keyId);
        if (keys!.has(identity)) fail(keyId, "Duplicate YAML ordered mapping key");
        keys!.add(identity);
        result.set(key, itemValue);
      } else result.push(entry);
    }
    return result;
  }

  function mappingValue(
    id: number,
    anchor: number,
    prefix: string | undefined,
    forceMap: boolean,
    asSet: false,
  ): Map<unknown, unknown> | Record<string, unknown>;
  function mappingValue(
    id: number,
    anchor: number,
    prefix: string | undefined,
    forceMap: boolean,
    asSet: boolean,
  ): Map<unknown, unknown> | Record<string, unknown> | Set<unknown>;
  function mappingValue(
    id: number,
    anchor: number,
    prefix: string | undefined,
    forceMap: boolean,
    asSet: boolean,
  ) {
    const keepKeys = useMap || forceMap || asSet;
    const members = asSet ? new Set<unknown>() : undefined;
    const state = id === root ? stream : undefined;
    const entries =
      !asSet && keepKeys
        ? state?.output instanceof Map
          ? state.output
          : new Map<unknown, unknown>()
        : undefined;
    const keyed = members ?? entries;
    const object: Record<string, unknown> | undefined = keyed
      ? undefined
      : state?.output && !(state.output instanceof Map)
        ? state.output
        : {};
    const mapping = keyed ?? object!;
    if (!forceMap) selectedCollections?.set(id, mapping);
    if (anchor) anchored.set(anchor, mapping);
    let projected = state?.projected;
    let canonical = state?.canonical;
    const customKeys = mapKey && uniqueKeys ? (state?.customKeys ?? new Set()) : undefined;
    const explicitKeys =
      merge && !asSet && !forceMap ? (state?.explicitKeys ?? new Set()) : undefined;
    for (let node = child(id); node;) {
      const keyId = node;
      node = next(node);
      if (explicitKeys && isMergeKey(keyId, read, contentOf)) {
        mergeInto(entries ?? object!, value(node, false, prefix), node);
        node = next(node);
        continue;
      }
      const key =
        !customTags.length && read(keyId) === plainStringRecord
          ? plainKey(keyId)
          : value(keyId, stringKeys, prefix);
      if (customKeys) {
        const identity = mapKey!(key);
        if (customKeys.has(identity)) fail(keyId, "Duplicate YAML mapping key");
        customKeys.add(identity);
      }
      let property;
      let objectKey = "";
      if (typeof key === "string") {
        property = objectKey = key;
        if (projected?.has(key)) fail(keyId, "Mapping keys collide in the JavaScript result");
        if (
          uniqueKeys &&
          !mapKey &&
          (explicitKeys
            ? explicitKeys.has(key)
            : keyed
              ? keyed.has(key)
              : Object.hasOwn(object!, key))
        ) {
          fail(keyId, "Duplicate YAML mapping key");
        }
      } else {
        const identity = signature(keyId);
        if (keepKeys) {
          property = key;
        } else if (key !== null && typeof key === "object") {
          const json = !Array.isArray(key);
          measureKeyProjection(key, keyId, json);
          property = objectKey = json ? JSON.stringify(key) : String(key);
        } else {
          property = objectKey = key === null ? "" : stringKey(key);
        }
        projected ??= new Map();
        canonical ??= new Map();
        if (
          (explicitKeys
            ? explicitKeys.has(property)
            : keyed
              ? keyed.has(property)
              : Object.hasOwn(object!, objectKey)) &&
          projected.get(property) !== identity
        ) {
          fail(keyId, "Mapping keys collide in the JavaScript result");
        }
        if (canonical.has(identity)) {
          if (uniqueKeys && !mapKey) fail(keyId, "Duplicate YAML mapping key");
          const previous = canonical.get(identity);
          if (previous !== property && !(Number.isNaN(previous) && Number.isNaN(property))) {
            if (keyed) keyed.delete(previous);
            else delete object![String(previous)];
            projected.delete(previous);
          }
        }
        projected.set(property, identity);
        canonical.set(identity, property);
      }
      explicitKeys?.add(property);
      const resolved = value(node, false, prefix);
      if (object) {
        if (objectKey === "__proto__") setProperty(object, objectKey, resolved);
        else object[objectKey] = resolved;
      } else if (entries) entries.set(property, resolved);
      else {
        if (resolved !== null) fail(node, "YAML set values must be null");
        members!.add(property);
      }
      node = next(node);
    }
    if (state)
      Object.assign(state, { output: mapping, projected, canonical, customKeys, explicitKeys });
    return mapping;
  }

  // Reuse the validated keys of the first mapping in a sequence. Verify the
  // entire row before resolving values so a mismatch never visits an alias twice.
  function readRecordRows(first: number, list: unknown[], prefix: string | undefined) {
    const keys: string[] = [];
    for (let key = child(first); key; key = next(next(key))) {
      if (read(key) !== plainStringRecord) return first;
      keys.push(text(read(key, 4), read(key, 8)));
    }
    list.push(value(first, false, prefix));
    const slots: number[] = [];
    let row = next(first);
    while (row && read(row) === 5) {
      let key = child(row);
      for (let i = 0; i < keys.length; i++) {
        if (!key || read(key) !== plainStringRecord || text(read(key, 4), read(key, 8)) !== keys[i])
          return row;
        const slot = next(key);
        slots[i] = slot;
        key = next(slot);
      }
      if (key) return row;
      const object = {};
      for (let i = 0; i < keys.length; i++)
        setProperty(object, keys[i], value(slots[i], false, prefix));
      list.push(object);
      row = next(row);
    }
    return row;
  }

  function sequenceValue(id: number, anchor: number, prefix: string | undefined) {
    let node = child(id);
    // Short sequences need no spare capacity. Anchors and selections must publish
    // the array before resolving any child, even for single-element cycles.
    if (node && !anchor && !selectedCollections) {
      const second = next(node);
      if (!second) return [value(node, false, prefix)];
      if (!next(second)) return [value(node, false, prefix), value(second, false, prefix)];
    }
    const list: unknown[] = [];
    selectedCollections?.set(id, list);
    // Publish anchored collections before traversing their members so aliases can form cycles.
    if (anchor) anchored.set(anchor, list);
    if (
      node &&
      read(node) === 5 &&
      next(node) &&
      read(next(node)) === 5 &&
      !useMap &&
      !merge &&
      !mapKey &&
      !customTags.length &&
      !selectedCollections
    )
      node = readRecordRows(node, list, prefix);
    for (; node; node = next(node)) list.push(value(node, false, prefix));
    return list;
  }

  function decimalValue(start: number, end: number) {
    // With at most 15 digits both operands are exact integers. Only the final
    // division rounds. Leave exponents and longer decimals to Number.
    const negative = input[start] === 45;
    const first = negative ? start + 1 : start;
    if (end - first <= 16) {
      let digits = 0;
      let scale = 1;
      let point = false;
      for (let i = first; i < end; i++) {
        const byte = input[i];
        if (byte === 46) {
          point = true;
          continue;
        }
        if (byte < 48 || byte > 57) return Number(text(start, end));
        digits = digits * 10 + (byte - 48);
        if (point) scale *= 10;
      }
      return (negative ? -digits : digits) / scale;
    }
    return Number(text(start, end));
  }

  function value(
    raw: number,
    forceString: boolean,
    inheritedPrefix?: string,
    forceMap = false,
  ): unknown {
    const at = raw * recordSize;
    const type = records.getUint32(at, true);
    if (!customTags.length) {
      // Match the full record word to exclude cooked text and property wrappers.
      if (type === plainStringRecord)
        return text(records.getUint32(at + 4, true), records.getUint32(at + 8, true));
      if (type === 2 || type === 3)
        return text(records.getUint32(at + 4, true) + 1, records.getUint32(at + 8, true) - 1);
      if (!forceString && !selectedCollections) {
        // Plain scalar codes match plainValue. Only inline payloads reach these cases.
        if (type === ((5 << 8) | 1)) {
          const number =
            records.getInt32(at + 20, true) * 0x100000000 + records.getUint32(at + 12, true);
          return intAsBigInt ? BigInt(number) : number;
        }
        if (type === ((6 << 8) | 1))
          return decimalValue(records.getUint32(at + 4, true), records.getUint32(at + 8, true));
        if (type === ((3 << 8) | 1)) return false;
        if (type === ((4 << 8) | 1)) return true;
        if (type === 5) return mappingValue(raw, 0, inheritedPrefix, forceMap, false);
        if (type === 4) return sequenceValue(raw, 0, inheritedPrefix);
      }
    }
    return nodeValue(raw, forceString, inheritedPrefix, forceMap);
  }

  function nodeValue(
    raw: number,
    forceString: boolean,
    inheritedPrefix: string | undefined,
    forceMap: boolean,
  ): unknown {
    const node = properties(raw, inheritedPrefix);
    const { id, tag, anchor, explicit, prefix, descriptor } = node;
    if (tag === 9) {
      if (!read(id, 4)) {
        const entry = external(id);
        if ((++entry.count - 1) * entry.weight() > aliasLimit) fail(id, "Alias limit exceeded");
        if (entry.value === undefined) return fail(id, "An alias cannot resolve to itself");
        return forceString ? entry.asKey() : entry.value;
      }
      const target = aliasTarget(id);
      if (selection && !anchored.has(target)) {
        checkGraphDepth(id, ++aliasDepth, "YAML alias depth limit exceeded");
        const ref = definition(target);
        value(ref.id, false, ref.prefix);
        aliasDepth--;
      }
      const resolved = anchored.get(target);
      if (resolved === undefined) fail(id, "An alias cannot resolve to itself");
      if (forceString) {
        const bare = bareNode(target);
        const tag = kind(bare);
        if (tag === 4 || tag === 5) fail(id, "Expected a scalar mapping key");
        return contentOf(bare, tag);
      }
      return resolved;
    }
    if (explicit) checkKind(node);
    const ordered = explicit === tagUri.omap;
    const pairs = explicit === tagUri.pairs;
    const asSet = explicit === tagUri.set;
    if (forceString) {
      if (tag === 4 || tag === 5) fail(id, "Expected a scalar mapping key");
      const content = contentOf(id, tag);
      if (anchor) anchored.set(anchor, content);
      return content;
    }
    if (!forceMap && selectedCollections?.has(id)) return selectedCollections.get(id);
    if (explicit && customTags.length && (tag === 4 || tag === 5)) {
      const definition = customTags.find(
        (candidate) =>
          candidate.tag === explicit && candidate.collection === (tag === 4 ? "seq" : "map"),
      );
      if (definition?.collection) {
        const onError = (message: string) => fail(id, message);
        let source;
        let resolved;
        if (definition.collection === "seq") {
          source = sequenceValue(id, anchor, prefix);
          resolved = definition.resolve(source, onError, options);
        } else {
          source = mappingValue(id, anchor, prefix, forceMap, false);
          resolved = definition.resolve(source, onError, options);
        }
        if (anchor) {
          // An alias inside this collection already points to the original container.
          if (aliasCounts[anchor] && resolved !== source)
            fail(id, "Cannot replace a self-referencing tagged collection");
          anchored.set(anchor, resolved);
        }
        return resolved;
      }
    }
    if (tag === 4) {
      if (ordered || pairs) return orderedEntries(id, anchor, prefix, ordered);
      return sequenceValue(id, anchor, prefix);
    }
    if (tag === 5) return mappingValue(id, anchor, prefix, forceMap, asSet);
    if (customTags.length) {
      let content;
      const definition = customTags.find((candidate) => {
        if (candidate.collection) return false;
        if (explicit) return candidate.tag === explicit;
        if (tag !== 1 || !candidate.default || !candidate.test) return false;
        content ??= contentOf(id, tag);
        candidate.test.lastIndex = 0;
        return candidate.test.test(content);
      });
      if (definition && !definition.collection) {
        const resolved = definition.resolve(
          content ?? contentOf(id, tag),
          (message) => fail(id, message),
          options,
        );
        if (anchor) anchored.set(anchor, resolved);
        return resolved;
      }
    }
    if (tag === 1 && !explicit) {
      const resolved = plainValue(id, intAsBigInt);
      if (anchor) anchored.set(anchor, resolved);
      return resolved;
    }
    const content = contentOf(id, tag);
    const type =
      descriptor && explicit !== tagUri.merge ? explicit!.slice(tagPrefix.length) : "str";
    if (explicit) taggedScalars[id] = { type, content, descriptor };
    const resolved = descriptor ? taggedValue(descriptor, type, content, intAsBigInt, id) : content;
    if (anchor) anchored.set(anchor, resolved);
    return resolved;
  }

  // Node lookup already selected a source record. Only tagged ancestors
  // can affect how it is decoded, including inherited YAML 1.0 prefixes.
  if (selection) {
    let prefix: string | undefined;
    let pairs = false;
    if (selection.taggedParents) {
      for (const raw of selection.taggedParents) {
        const node = properties(raw, prefix);
        checkKind(node);
        prefix = node.prefix;
        if (!selection.slot && node.id === selection.parent) {
          if (node.explicit === tagUri.set) return undefined;
          pairs = node.explicit === tagUri.pairs;
        }
      }
    }
    const result = value(selection.raw, false, prefix);
    if (pairs && kind(bareNode(selection.raw)) !== 5) return { [stringKey(result ?? "")]: null };
    return result;
  }

  const result = value(root, false);
  if (stream) {
    stream.mergeWork = mergeWork;
    stream.keyProjectionWork = keyProjectionWork;
    // Node IDs follow declaration order, including nested, shadowed anchors.
    if (stream.more)
      for (const id of [...anchored.keys()].sort((a, b) => a - b)) {
        const resolved = anchored.get(id);
        stream.anchors.set(text(read(id, 4), read(id, 8)), {
          value: resolved,
          get count() {
            return aliasCounts[id] ?? 1;
          },
          set count(n) {
            aliasCounts[id] = n;
          },
          weight: () => aliasWeight(id),
          signature: () => signature(id),
          asKey: () => {
            const bare = bareNode(id),
              tag = kind(bare);
            if (tag === 4 || tag === 5) fail(id, "Expected a scalar mapping key");
            return contentOf(bare, tag);
          },
          ordered: () => {
            const bare = bareNode(id),
              tag = kind(bare);
            if (tag === 5) {
              const k = child(bare);
              if (!k || next(next(k))) return fail(bare, "Expected one key per YAML ordered entry");
              const pair =
                resolved instanceof Map
                  ? resolved.entries().next().value
                  : Object.entries(Object(resolved))[0];
              if (!pair) return fail(bare, "Expected one key per YAML ordered entry");
              return {
                identity: signature(k),
                key: resolved instanceof Map ? pair[0] : value(k, stringKeys),
                pairValue: pair[1],
                mapping: true,
              };
            }
            if (![1, 2, 3, 6].includes(tag))
              return fail(bare, "Expected a scalar or a mapping with one key");
            return {
              identity: signature(id),
              key: stringKeys ? contentOf(bare, tag) : resolved,
              mapping: false,
            };
          },
        });
      }
  }
  return result;
}
