export type YAMLVersion = "1.0" | "1.1" | "1.2" | "1.3-draft";
export type Schema = "core" | "json" | "failsafe";

export interface ScalarTag {
  tag: string;
  /** Apply this definition to untagged plain scalars matching test. */
  default?: boolean;
  test?: RegExp;
  resolve(source: string, onError: (message: string) => never, options: ParseOptions): unknown;
}

export interface ParseOptions {
  /** Parsing version. Defaults to "1.2" regardless of the %YAML directive. */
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
  /** Customize equality used by duplicate-key detection. */
  mapKey?: (key: unknown) => unknown;
  /** Additional scalar tag resolvers. */
  customTags?: readonly ScalarTag[];
}

export interface StringifyOptions {
  /** Emit a directive for the selected version. */
  version?: YAMLVersion;
  indent?: number;
  schema?: Schema;
}

export type ScalarValue = string | number | bigint | boolean | Date | Uint8Array | null;

export interface NodeProperties {
  tag?: string;
  anchor?: string;
  headComment?: string;
  lineComment?: string;
  footComment?: string;
  /** Inclusive start and exclusive end UTF-8 byte offsets. */
  range?: [number, number];
}

export type ScalarStyle = "plain" | "single" | "double" | "literal" | "folded";
export type CollectionStyle = "flow" | "block";

export interface Scalar extends NodeProperties {
  type: "scalar";
  value: ScalarValue;
  style: ScalarStyle;
}

export interface Alias extends NodeProperties {
  type: "alias";
  name: string;
}

export interface YAMLMap extends NodeProperties {
  type: "map";
  items: Pair[];
  flow: boolean;
}

export interface YAMLSeq extends NodeProperties {
  type: "seq";
  items: YAMLNode[];
  flow: boolean;
}

export interface Pair {
  key: YAMLNode;
  value: YAMLNode;
}

export type YAMLNode = Scalar | Alias | YAMLMap | YAMLSeq;
