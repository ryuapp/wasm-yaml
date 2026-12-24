import { record } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import {
  parse,
  parseAll,
  parseAllDocuments,
  parseDocument,
  parseEvents,
  stringify,
  YAML,
  YAMLParseError,
} from "wasm-yaml";

test("standalone parsers accept the same inputs and options as YAML methods", () => {
  expect(parse(stringify({ name: "demo" }))).toStrictEqual({ name: "demo" });
  const bytes = new TextEncoder().encode("42");
  expect(parse(bytes, { integers: "bigint" })).toBe(42n);
  expect(parseAll("1\n---\n2", { integers: "bigint" })).toStrictEqual([1n, 2n]);
  expect(() => parse("a: 1\na: 2")).toThrow(YAMLParseError);
});

test("standalone documents and event iterators remain usable after the call", () => {
  const options = { version: "1.1" } as const;
  const events = parseEvents("on", options);
  const doc = parseDocument("enabled: yes # keep\n", options);
  const docs = parseAllDocuments("on\n---\noff\n", options);
  expect(doc.get("enabled")!.value).toBe(true);
  doc.set("enabled", false);
  expect(doc.toString()).toBe("enabled: false # keep\n");
  expect(docs.map((part) => part.get([])?.value)).toStrictEqual([true, false]);
  docs[1].set([], 42);
  expect(docs[1].get([])?.value).toBe(42);
  using yaml = new YAML(options);
  expect(yaml).not.toHaveProperty("stringify");
  expect(events.toArray()).toStrictEqual(yaml.parseEvents("on").toArray());
});

test("node lookup preserves aliases while JS conversion resolves them", () => {
  const doc = parseDocument("base: &config { port: 80 }\ncopy: *config\n");
  expect(doc.get("copy")?.kind).toBe("alias");
  expect(doc.get(["copy", "port"])).toBeUndefined();
  expect(record(doc.get("copy")?.value).port).toBe(80);
  doc.get(["base", "port"])!.value = 90;
  const result = record(doc.get([])?.value);
  expect(result.copy).toBe(result.base);
  expect(result.copy).toStrictEqual({ port: 90 });
  expect(doc).not.toHaveProperty("toJS");
  expect(doc).not.toHaveProperty("getValue");
});

test("default object mapping, optional nested Map and exact bigint values", () => {
  using yaml = new YAML();
  expect(yaml.parse("42", { integers: "number" })).toBe(42);
  expect(yaml.parse("outer: {n: 42}")).toStrictEqual({ outer: { n: 42 } });
  expect(
    yaml.parse("outer: {1: 9007199254740993, '1': 42.0}", { mappings: "map", integers: "bigint" }),
  ).toStrictEqual(
    new Map([
      [
        "outer",
        new Map<string | bigint, number | bigint>([
          [1n, 9007199254740993n],
          ["1", 42],
        ]),
      ],
    ]),
  );
  expect(() => yaml.parse("1: a\n'1': b")).toThrow(/collide/);
});

test("repeated plain keys compare the full UTF-8 spelling before reuse", () => {
  const padding = "#".repeat(16384);
  const source = `${padding}
first: {abcd松x: 1, abcd雪x: 2, abcd雪yx: 3}
second: {abcd雪yx: 4, abcd松x: 5, abcd雪x: 6}
`;
  const expected = {
    first: { abcd松x: 1, abcd雪x: 2, abcd雪yx: 3 },
    second: { abcd雪yx: 4, abcd松x: 5, abcd雪x: 6 },
  };
  expect(parse(source)).toStrictEqual(expected);
  expect(parse(new TextEncoder().encode(source))).toStrictEqual(expected);
  // Different lengths can also share a cache slot.
  expect(parse(`${padding}\nex: 1\naaq: 2`)).toStrictEqual({ ex: 1, aaq: 2 });
  expect(() => parse(`${source}first: 0`)).toThrow(/Duplicate/);
});

test("short sequences preserve anchor identity and decimal rounding", () => {
  const cycle = parse("&a [*a]");
  expect(Array.isArray(cycle) && cycle[0]).toBe(cycle);
  const numbers = [
    "-0.0",
    "0.125",
    "-.25",
    "1.",
    "0.12345678901234",
    "123456789012345.6",
    "1.2e-34",
    "1e+20",
    "+1.5",
  ];
  const input = numbers.map((number) => `- [${number}, [${number}]]`).join("\n");
  expect(parse(input)).toStrictEqual(numbers.map((n) => [Number(n), [Number(n)]]));
});

test("record sequences preserve values and aliases across changes in shape", () => {
  const rows = parse(`
- {id: 1, name: &name one, tags: [a, b]}
- {id: 2, name: *name, tags: [c, d]}
- {id: 3, name: three}
- {name: four, id: 4, active: true}
`);
  expect(rows).toStrictEqual([
    { id: 1, name: "one", tags: ["a", "b"] },
    { id: 2, name: "one", tags: ["c", "d"] },
    { id: 3, name: "three" },
    { name: "four", id: 4, active: true },
  ]);
  expect(parse("[{a: 1}, {a: 2, b: 3}, null]")).toStrictEqual([{ a: 1 }, { a: 2, b: 3 }, null]);
  expect(parse("[{a: 1}, {b: 2}, null]")).toStrictEqual([{ a: 1 }, { b: 2 }, null]);
  expect(parse("[{a: 1}, {'a': 2}, null]")).toStrictEqual([{ a: 1 }, { a: 2 }, null]);
  expect(parse("[{'a': 1}, {a: 2}, null]")).toStrictEqual([{ a: 1 }, { a: 2 }, null]);
  expect(parse("[{__proto__: x}, {__proto__: y}, null]")).toStrictEqual([
    { ["__proto__"]: "x" },
    { ["__proto__"]: "y" },
    null,
  ]);
  expect(parse("[{a: &v 1, b: 2}, {a: *v, c: 3}, null]", { maxAliasCount: 1 })).toStrictEqual([
    { a: 1, b: 2 },
    { a: 1, c: 3 },
    null,
  ]);
  expect(parse("[{}, {}, false]")).toStrictEqual([{}, {}, false]);
  expect(parse("[{a: 1}, {a: 2}]", { integers: "bigint" })).toStrictEqual([{ a: 1n }, { a: 2n }]);
  expect(() => parse("[{a: 1}, {a: 2, a: 3}]")).toThrow(/Duplicate/);
  expect(() => parse("[{a: 1, b: 2}, {a: 2, a: 3}]")).toThrow(/Duplicate/);
});

test("duplicate keys compare resolved YAML values, including collection keys", () => {
  using yaml = new YAML();
  expect(() => yaml.parse("11: a\n0xB: b")).toThrow(/Duplicate/);
  expect(() => yaml.parse("{[1, 2]: a, [1, 2]: b}", { mappings: "map" })).toThrow(/Duplicate/);
  expect(yaml.parse("11: a\n0xB: b", { uniqueKeys: false })).toStrictEqual({ 11: "b" });
});

test("binary node IDs preserve both aliases and cycles", () => {
  using yaml = new YAML();
  const result = record(yaml.parse("root: &root { loop: *root }\nref: *root"));
  expect(result.root).toBe(result.ref);
  expect(record(result.root).loop).toBe(result.root);
  expect(() => yaml.parse("&root *root")).toThrow(YAMLParseError);
  expect(() => yaml.parse("*unknown")).toThrow(YAMLParseError);
});

test("tagged anchors preserve scalar types and collection identity", () => {
  using yaml = new YAML();
  const source = [
    "string: !!str &text 42",
    "stringAlias: *text",
    "integer: &number !!int '9007199254740993'",
    "integerAlias: *number",
    "cycle: !!map &node {self: *node}",
    "cycleAlias: *node",
  ].join("\n");
  const result = record(yaml.parse(source, { integers: "bigint" }));
  expect(result.string).toBe("42");
  expect(result.stringAlias).toBe("42");
  expect(result.integer).toBe(9007199254740993n);
  expect(result.integerAlias).toBe(9007199254740993n);
  expect(result.cycle).toBe(result.cycleAlias);
  expect(record(result.cycle).self).toBe(result.cycle);
});

test("alias budget permits exactly 100 direct uses by default", () => {
  using yaml = new YAML();
  const source = (count: number) => "a: &a []\nrefs: [" + Array(count).fill("*a").join(", ") + "]";
  expect(yaml.parse(source(100))).toHaveProperty("refs.length", 100);
  expect(() => yaml.parse(source(101))).toThrow(/Alias limit/);
  expect(() => yaml.parse(source(1), { maxAliasCount: 0 })).toThrow(/Alias limit/);
  expect(() => yaml.parse(source(1), { maxAliasCount: -1 })).toThrow(RangeError);
  expect(yaml.parse(source(101), { maxAliasCount: 101 })).toHaveProperty("refs.length", 101);
  expect(yaml.parse("a: &a 1", { maxAliasCount: 0 })).toHaveProperty("a", 1);
});

test("UTF-8 input, BOM, malformed byte offset, and YAML directives", () => {
  using yaml = new YAML();
  const encoder = new TextEncoder();
  expect(yaml.parse(encoder.encode("\uFEFF%YAML 1.2\n---\n日本語: yes"))).toStrictEqual({
    日本語: "yes",
  });
  expect(() => yaml.parse(Uint8Array.of(97, 10, 0xff))).toThrow(
    expect.objectContaining({
      name: "YAMLParseError",
      line: 2,
      column: 1,
      byteOffset: 2,
    }),
  );
  expect(yaml.parse("%YAML 1.1\n---\nfoo: yes")).toStrictEqual({ foo: "yes" });
});

test("different schemas resolve plain scalars", () => {
  using yaml = new YAML();
  expect(yaml.parse("a: true\nb: 42", { schema: "failsafe" })).toStrictEqual({
    a: "true",
    b: "42",
  });
  expect(yaml.parse('{"a":1}', { schema: "json" })).toStrictEqual({ a: 1 });
  expect(() => yaml.parse("undef", { schema: "json" })).toThrow(YAMLParseError);
  expect(() => yaml.parse("---\n1\n---\n2")).toThrow(YAMLParseError);
});

test("single-document parsing returns null for empty input and null documents", () => {
  using yaml = new YAML();
  const encoder = new TextEncoder();
  for (const source of ["", "  \r\n", "# comment\n", "---\n", "null\n", "~\n"]) {
    expect(yaml.parse(source)).toBe(null);
    expect(yaml.parse(encoder.encode(source))).toBe(null);
  }
  expect(yaml.parseAll("# comment\n")).toStrictEqual([]);
  expect(yaml.parseAll("---\n")).toStrictEqual([null]);
});

test("plain scalar records preserve large numbers, signed zero and schema rules", () => {
  using yaml = new YAML();
  const source = "[-0, -0x1, 0xFFFFFFFFFFFFFFFFFFFFFFFF, 1.5e2, -.inf, .NaN, off, TRUE]";
  expect(yaml.parse(source, { integers: "bigint" })).toStrictEqual([
    0n,
    "-0x1",
    0xffffffffffffffffffffffffn,
    150,
    -Infinity,
    NaN,
    "off",
    true,
  ]);
  expect(yaml.parse("[-0, -1e-999, 0, 1e999]", { schema: "json" })).toStrictEqual([
    -0,
    -0,
    0,
    Infinity,
  ]);
  expect(() => yaml.parse("[01]", { schema: "json" })).toThrow(YAMLParseError);
  expect(yaml.parse("[TRUE, 0x10]", { schema: "failsafe" })).toStrictEqual(["TRUE", "0x10"]);
});

test("reuses growing memory and keeps previous JS values alive after disposal", () => {
  let parser;
  let previous;
  {
    using yaml = new YAML();
    parser = yaml;
    previous = record(yaml.parse("__proto__: { own: yes }\nx: [1]"));
    expect(yaml.parse("x: " + "a".repeat(128 * 1024))).toHaveProperty("x.length", 128 * 1024);
    expect(() => yaml.parse("[broken")).toThrow(YAMLParseError);
    expect(yaml.parse("x: [2]")).toStrictEqual({ x: [2] });
  }
  expect(Object.getPrototypeOf(previous)).toBe(Object.prototype);
  expect(previous.__proto__).toStrictEqual({ own: "yes" });
  expect(previous.x).toStrictEqual([1]);
  expect(() => parser.parse("x")).toThrow(TypeError);
  parser[Symbol.dispose]();
});
