import type { CustomTag, StringifyOptions, ScalarStyle, ScalarValue } from "./types.ts";
import { effectiveSchema, plainType } from "./runtime.ts";
import { encodeBase64 } from "./base64.ts";
import { checkedTags, tagPrefix, tagToken } from "./tags.ts";
import { defaultVersion, isLegacy, numberText, versionCode } from "./versions.ts";

/** Source metadata shared by the structural YAML node types. */
interface NodeProperties {
  /** Explicit tag identifying the node's type. */
  tag?: string;
  /** Anchor name without the leading `&`. */
  anchor?: string;
  /** Comment preceding the node. */
  headComment?: string;
  /** Comment on the same line as the node. */
  lineComment?: string;
  /** Comment following the node. */
  footComment?: string;
  /** Inclusive start and exclusive end UTF-8 byte offsets. */
  range?: [number, number];
}

/** A scalar value and its YAML presentation. */
interface Scalar extends NodeProperties {
  /** Identifies a scalar node. */
  type: "scalar";
  /** Resolved JavaScript value. */
  value: ScalarValue;
  /** Quoting or block style used to represent the scalar. */
  style: ScalarStyle;
}

/** A reference to an anchored YAML node. */
interface Alias extends NodeProperties {
  /** Identifies an alias node. */
  type: "alias";
  /** Target anchor name without the leading `*`. */
  name: string;
}

/** A YAML mapping whose keys and values are nodes. */
interface YAMLMap extends NodeProperties {
  /** Identifies a mapping node. */
  type: "map";
  /** Key-value pairs in document order. */
  items: Pair[];
  /** Whether the mapping uses braces. */
  flow: boolean;
}

/** An ordered YAML sequence. */
interface YAMLSeq extends NodeProperties {
  /** Identifies a sequence node. */
  type: "seq";
  /** Sequence elements in document order. */
  items: YAMLNode[];
  /** Whether the sequence uses square brackets. */
  flow: boolean;
}

/** One entry in a YAML mapping. */
interface Pair {
  /** Key node, which may itself be a collection. */
  key: YAMLNode;
  /** Node associated with the key. */
  value: YAMLNode;
}

/** A structural YAML node. Use `type` to distinguish the four variants. */
type YAMLNode = Scalar | Alias | YAMLMap | YAMLSeq;

function primitive(value: unknown): Scalar {
  if (value === undefined) value = null;
  if (typeof value === "string") {
    return { type: "scalar", value: value.toWellFormed(), style: "plain" };
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean"
  ) {
    return { type: "scalar", value, style: "plain" };
  }
  throw new TypeError("Cannot stringify a " + typeof value + " as YAML");
}

function isMapping(value: unknown) {
  if (value instanceof Map) return true;
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function matchesImplicitTag(tags: readonly CustomTag[], text: string) {
  return tags.some((tag) => {
    if (tag.collection || !tag.default || !tag.test) return false;
    tag.test.lastIndex = 0;
    return tag.test.test(text);
  });
}

function nodeFromJS(
  value: unknown,
  source: string,
  rootAnchor: string,
  tags: readonly CustomTag[],
) {
  const seen = new Map<object, YAMLNode>();
  let counter = 0;
  const rootValue = value;
  const root = visit(value);
  if (rootAnchor) root.anchor = rootAnchor;
  return root;

  function visit(value: unknown): YAMLNode {
    const original = value !== null && typeof value === "object" ? value : undefined;
    const existing = original && seen.get(original);
    if (existing) {
      if (!existing.anchor) {
        if (value === rootValue && rootAnchor) existing.anchor = rootAnchor;
        else {
          do {
            existing.anchor = "a" + ++counter;
          } while (source.includes("&" + existing.anchor));
        }
      }
      return { type: "alias", name: existing.anchor };
    }
    for (const tag of tags) {
      if (!tag.identify?.(value)) continue;
      const data = tag.represent!(value);
      if (
        (tag.collection === "seq" && !Array.isArray(data)) ||
        (tag.collection === "map" && !isMapping(data)) ||
        (!tag.collection && typeof data !== "string")
      )
        throw new TypeError("Invalid representation for " + tag.tag);
      const node = build(data, original);
      node.tag = tag.tag;
      return node;
    }
    return build(value, original);
  }

  // Remember the source object before visiting children of its representation.
  function build(value: unknown, original: object | undefined): YAMLNode {
    if (!value || typeof value !== "object") {
      const node = primitive(value);
      if (original) seen.set(original, node);
      if (tags.length && typeof value === "string" && matchesImplicitTag(tags, value))
        node.style = "double";
      return node;
    }
    if (value instanceof Date || value instanceof Uint8Array) {
      const binary = value instanceof Uint8Array;
      if (!binary && Number.isNaN(value.getTime())) throw new TypeError("Invalid YAML timestamp");
      const node: Scalar = {
        type: "scalar",
        value: binary ? new Uint8Array(value) : new Date(value),
        style: "plain",
        ...(binary ? { tag: "tag:yaml.org,2002:binary" } : {}),
      };
      seen.set(value, node);
      return node;
    }
    if (Array.isArray(value)) {
      const node: YAMLSeq = { type: "seq", items: [], flow: false };
      if (original) seen.set(original, node);
      for (const item of value) node.items.push(visit(item));
      return node;
    }
    const node: YAMLMap = { type: "map", items: [], flow: false };
    if (original) seen.set(original, node);
    if (value instanceof Set) {
      node.tag = "tag:yaml.org,2002:set";
      for (const key of value) node.items.push({ key: visit(key), value: primitive(null) });
    } else {
      if (!isMapping(value)) {
        throw new TypeError("Expected a plain object, Map, array, or YAML scalar");
      }
      const entries = value instanceof Map ? value : Object.entries(value);
      for (const [key, item] of entries) {
        if (item !== undefined) node.items.push({ key: visit(key), value: visit(item) });
      }
    }
    return node;
  }
}

function needsEscape(c: number) {
  return (c >= 127 && c <= 159) || c === 0x2028 || c === 0x2029 || c === 0xfffe || c === 0xffff;
}

export function quote(text: string) {
  const quoted = JSON.stringify(text.toWellFormed());
  let result = "";
  let start = 0;
  for (let i = 0; i < quoted.length; i++) {
    const code = quoted.charCodeAt(i);
    if (!needsEscape(code)) continue;
    result += quoted.slice(start, i) + "\\u" + code.toString(16).padStart(4, "0");
    start = i + 1;
  }
  return result + quoted.slice(start);
}

export function flowIndicator(code: number) {
  // Comma, square brackets and braces delimit flow entries.
  return code === 44 || code === 91 || code === 93 || code === 123 || code === 125;
}

function plainString(value: string, schema: ReturnType<typeof effectiveSchema>) {
  if (
    !value ||
    value.trim() !== value ||
    "-?:,[]{}#&*!|>'\"%@\x60".includes(value[0]) ||
    (value.startsWith("...") && (value.length === 3 || value[3] === " " || value[3] === "\t")) ||
    plainType(value, schema) !== "str"
  )
    return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 32 || needsEscape(c) || c === 0xfeff || flowIndicator(c)) return false;
    if (c === 58 && (i + 1 === value.length || !value[i + 1].trim())) return false;
    if (c === 35 && !value[i - 1].trim()) return false;
  }
  return true;
}

function scalar(node: Scalar, schema: ReturnType<typeof effectiveSchema>, legacyNumbers: boolean) {
  const { value } = node;
  if (value === null) return "null";
  if (value instanceof Date) return timestampText(value);
  if (value instanceof Uint8Array) return quote(encodeBase64(value));
  if (typeof value === "number") return numberText(value, legacyNumbers);
  if (typeof value === "string")
    return node.style === "plain" && value !== "<<" && plainString(value, schema)
      ? value
      : quote(value);
  return String(value);
}

function timestampText(date: Date) {
  const year = date.getUTCFullYear();
  if (year >= 0 && year <= 9999) return date.toISOString();
  // Only the written year must have four digits. An offset can carry the
  // instant across either boundary by up to 23 hours and 59 minutes.
  const maxOffset = (23 * 60 + 59) * 60_000;
  const local = new Date(date.getTime() + (year < 0 ? maxOffset : -maxOffset));
  const localYear = local.getUTCFullYear();
  if (localYear !== 0 && localYear !== 9999)
    throw new TypeError("Date cannot be represented as a YAML timestamp");
  return local.toISOString().slice(0, -1) + (year < 0 ? "+23:59" : "-23:59");
}

/**
 * Serialize a JavaScript value as a YAML document ending in a newline.
 * Repeated object references are represented with anchors and aliases.
 *
 * @param value - A scalar, plain object, array, Map or Set. Dates and Uint8Arrays
 * are emitted as timestamps and binary scalars respectively.
 * @param options - Indentation, schema and optional YAML version directive.
 * @returns YAML text.
 * @example
 * ```ts
 * stringify({ port: 8080 }); // "port: 8080\n"
 * ```
 */
export function stringify(value: unknown, options?: StringifyOptions): string {
  return emitValue(value, options, false);
}

export function needsExplicitKey(text: string): boolean {
  if (text.length <= 1024) return false;
  let end = 0;
  for (let count = 0; count < 1024 && end < text.length; count++) {
    end += text.codePointAt(end)! > 0xffff ? 2 : 1;
  }
  return end < text.length;
}

/** A self-contained value for insertion into a block or flow collection. */
export function stringifyFragment(
  value: unknown,
  version: StringifyOptions["version"],
  source = "",
  rootAnchor = "",
  verbatim = false,
  itemSeparator?: string,
): string {
  return emitValue(value, { version }, itemSeparator ?? true, source, rootAnchor, verbatim);
}

function emitValue(
  value: unknown,
  options: StringifyOptions | undefined,
  fragment: boolean | string,
  source = "",
  rootAnchor = "",
  verbatim = false,
): string {
  const tags = checkedTags(options?.customTags);
  const root = nodeFromJS(value, source, rootAnchor, tags);
  const width = options?.indent ?? 2;
  if (!Number.isSafeInteger(width) || width < 1 || width > 64)
    throw new RangeError("indent must be an integer from 1 to 64");
  const version = options?.version ?? defaultVersion;
  const minorVersion = versionCode(version) - 10;
  const schema = effectiveSchema(options?.schema, version);
  // Explicit float tags follow the document version even under the failsafe schema.
  const legacyNumbers = schema === "legacy" || (schema === "failsafe" && isLegacy(version));
  const lines: string[] = [];
  function builtinTag(name: string) {
    return verbatim ? "!<" + tagPrefix + name + ">" : (version === "1.0" ? "!" : "!!") + name;
  }

  function properties(node: YAMLNode) {
    const fields: string[] = [];
    if (node.anchor) fields.push("&" + node.anchor);
    if (node.tag !== undefined)
      fields.push(
        node.tag === tagPrefix + "binary" || node.tag === tagPrefix + "set"
          ? builtinTag(node.tag.slice(tagPrefix.length))
          : tagToken(node.tag, version === "1.0"),
      );
    else if (node.type === "scalar" && typeof node.value !== "string") {
      const text = scalar(node, schema, legacyNumbers);
      const type = node.value instanceof Date ? "timestamp" : plainType(text, "core");
      if (
        type &&
        (type !== plainType(text, schema) || (tags.length && matchesImplicitTag(tags, text)))
      )
        fields.push(builtinTag(type));
    }
    return fields.join(" ");
  }

  function inline(node: YAMLNode, props = properties(node)) {
    let text: string;
    switch (node.type) {
      case "alias":
        text = "*" + node.name;
        break;
      case "scalar":
        text = scalar(node, schema, legacyNumbers);
        break;
      case "seq":
        text = "[" + node.items.map((item) => inline(item)).join(", ") + "]";
        break;
      case "map":
        text =
          "{" +
          node.items
            .map(
              ({ key, value }) =>
                inline(key) + (key.type === "alias" ? " : " : ": ") + inline(value),
            )
            .join(", ") +
          "}";
        break;
    }
    return props ? props + " " + text : text;
  }

  function emit(node: YAMLNode, depth: number, prefix = "") {
    const pad = " ".repeat(depth);
    const props = properties(node);
    if ((node.type !== "map" && node.type !== "seq") || !node.items.length) {
      lines.push(pad + (prefix ? prefix + " " : "") + inline(node, props));
      return;
    }
    const head = prefix && props ? prefix + " " + props : prefix || props;
    if (head) lines.push(pad + head);
    const childDepth = prefix ? depth + width : depth;
    if (node.type === "seq") {
      for (const item of node.items) emit(item, childDepth, "-");
    } else {
      for (const { key, value } of node.items) {
        if (key.type !== "scalar" || needsExplicitKey(inline(key))) {
          emit(key, childDepth, "?");
          emit(value, childDepth, ":");
        } else {
          emit(value, childDepth, inline(key) + ":");
        }
      }
    }
  }

  if (typeof fragment === "string" && root.type === "seq")
    return root.items.map((item) => inline(item)).join(fragment);
  if (fragment) return inline(root);
  if (options?.version !== undefined) {
    if (version === "1.0") lines.push("--- %YAML:1.0");
    else lines.push("%YAML 1." + minorVersion, "---");
  }
  emit(root, 0);
  return lines.join("\n") + "\n";
}
