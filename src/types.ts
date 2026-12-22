/**
 * @experimental Support for `"1.3-draft"` will be removed in a future release.
 */
type DraftVersion = "1.3-draft";

/**
 * YAML version used for parsing or serialization. Defaults to `"1.2"`.
 * The experimental `"1.3-draft"` option will be removed in a future release.
 */
export type YAMLVersion = "1.0" | "1.1" | "1.2" | DraftVersion;

/**
 * Rules for resolving untagged plain scalars. The core schema recognizes YAML
 * literals, JSON restricts them to JSON syntax, and failsafe keeps them as strings.
 */
export type Schema = "core" | "json" | "failsafe";

interface Tag<T> {
  /** Resolved tag name, such as `!duration` or an expanded tag URI. */
  tag: string;
  /** Convert decoded text or a collection of resolved children to a JavaScript value.
   * For a self-referencing collection, modify and return the original collection.
   * Call onError to report a parse error at this node.
   */
  resolve(source: T, onError: (message: string) => never, options: ParseOptions): unknown;
  /** Select values for serialization. Supply together with represent. */
  identify?(value: unknown): boolean;
  /** Return data for the tagged node. Scalar strings are escaped by the emitter. */
  represent?(value: unknown): T;
}

/** A custom rule for converting scalar text to a JavaScript value. */
export interface ScalarTag extends Tag<string> {
  /** Omit for scalars. */
  collection?: never;
  /** Also apply this definition to untagged plain scalars matching `test`. */
  default?: boolean;
  /** Pattern for implicit matches. Explicit tags are matched by name. */
  test?: RegExp;
}

/** A tagged mapping. The mappings option determines the input to resolve. */
export interface MappingTag extends Tag<Record<string, unknown> | Map<unknown, unknown>> {
  /** Match mapping nodes only. */
  collection: "map";
}

/** A tagged sequence of resolved values. */
export interface SequenceTag extends Tag<unknown[]> {
  /** Match sequence nodes only. */
  collection: "seq";
}

/** A tag definition shared by parsing and serialization. */
export type CustomTag = ScalarTag | MappingTag | SequenceTag;

/** Options for converting YAML documents into JavaScript values. */
export interface ParseOptions {
  /**
   * Parsing version. A `%YAML` directive does not override the selected version.
   * The experimental `"1.3-draft"` option will be removed in a future release.
   * @defaultValue `"1.2"`
   */
  version?: YAMLVersion;
  /** Scalar resolution schema. Defaults to the version’s schema. */
  schema?: Schema;
  /** Reject duplicate YAML keys. Defaults to true. */
  uniqueKeys?: boolean;
  /** JavaScript type for YAML mappings. Defaults to "object". */
  mappings?: "object" | "map";
  /** JavaScript type for YAML integers. Defaults to "number". */
  integers?: "number" | "bigint";
  /** Alias expansion limit per anchor. Defaults to 100. Use 0 to disable aliases. */
  maxAliasCount?: number;
  /** Enable YAML merge keys. Enabled by default in 1.0 and 1.1. */
  merge?: boolean;
  /** Resolve mapping keys as strings and reject collection keys. */
  stringKeys?: boolean;
  /** Return an identity for duplicate-key checks without changing the output key. */
  mapKey?: (key: unknown) => unknown;
  /** Resolve tagged nodes after their children. The first matching definition wins. */
  customTags?: readonly CustomTag[];
}

/** Options for serializing a JavaScript value as YAML. */
export interface StringifyOptions {
  /**
   * Emit a directive for the selected version. Omit to use YAML 1.2 without a directive.
   * The experimental `"1.3-draft"` option will be removed in a future release.
   */
  version?: YAMLVersion;
  /** Spaces per indentation level. Accepts integers from 1 to 64 and defaults to 2. */
  indent?: number;
  /** Schema used to decide which strings need quotes and which values need tags. */
  schema?: Schema;
  /** Emit the first tag whose identify callback matches each value. */
  customTags?: readonly CustomTag[];
}

/** JavaScript values representable as individual built-in YAML scalars. */
export type ScalarValue = string | number | bigint | boolean | Date | Uint8Array | null;

/** Source metadata shared by the structural YAML node types. */
export interface NodeProperties {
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

/** Scalar presentation. Literal uses `|` and folded uses `>`. */
export type ScalarStyle = "plain" | "single" | "double" | "literal" | "folded";
/** Collection presentation using delimiters (`flow`) or indentation (`block`). */
export type CollectionStyle = "flow" | "block";

/** A scalar value and its YAML presentation. */
export interface Scalar extends NodeProperties {
  /** Identifies a scalar node. */
  type: "scalar";
  /** Resolved JavaScript value. */
  value: ScalarValue;
  /** Quoting or block style used to represent the scalar. */
  style: ScalarStyle;
}

/** A reference to an anchored YAML node. */
export interface Alias extends NodeProperties {
  /** Identifies an alias node. */
  type: "alias";
  /** Target anchor name without the leading `*`. */
  name: string;
}

/** A YAML mapping whose keys and values are nodes. */
export interface YAMLMap extends NodeProperties {
  /** Identifies a mapping node. */
  type: "map";
  /** Key-value pairs in document order. */
  items: Pair[];
  /** Whether the mapping uses braces. */
  flow: boolean;
}

/** An ordered YAML sequence. */
export interface YAMLSeq extends NodeProperties {
  /** Identifies a sequence node. */
  type: "seq";
  /** Sequence elements in document order. */
  items: YAMLNode[];
  /** Whether the sequence uses square brackets. */
  flow: boolean;
}

/** One entry in a YAML mapping. */
export interface Pair {
  /** Key node, which may itself be a collection. */
  key: YAMLNode;
  /** Node associated with the key. */
  value: YAMLNode;
}

/** A structural YAML node. Use `type` to distinguish the four variants. */
export type YAMLNode = Scalar | Alias | YAMLMap | YAMLSeq;
