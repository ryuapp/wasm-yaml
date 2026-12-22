import { map, sequence } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import { stringify, YAML, YAMLParseError } from "wasm-yaml";

test("resolved flow scalar values survive a parser reuse and preserve escaped whitespace", () => {
  using yaml = new YAML();
  const source = [
    "plain: a",
    "  b",
    "single: 'it''s",
    "  folded'",
    'double: &name "\\U0001F338\\x20  ',
    '  value\\\\end"',
    "copy: *name",
  ].join("\r\n");
  const expected = {
    plain: "a b",
    single: "it's folded",
    double: "🌸  value\\end",
    copy: "🌸  value\\end",
  };
  const doc = yaml.parseDocument(source);
  const events = yaml.parseEvents(source);
  expect(yaml.parse(source)).toStrictEqual(expected);
  yaml.parse("x: " + "z".repeat(160_000));
  expect(doc.get([])?.value).toStrictEqual(expected);
  expect(
    events
      .filter((e) => e.type === "scalar")
      .map((e) => e.value)
      .toArray(),
  ).toStrictEqual([
    "plain",
    expected.plain,
    "single",
    expected.single,
    "double",
    expected.double,
    "copy",
  ]);
});

test("resolved block values survive parser reuse and use the configured version across a stream", () => {
  using yaml = new YAML();
  const source =
    "%YAML 1.1\n---\n>2-\n  first\u0085  second\n...\n%YAML 1.2\n---\n|2+\n  雪\u0085日\n\n";
  const values = ["first\u0085  second", "雪\u0085日\n\n"];
  const events = yaml.parseEvents(source);
  const docs = yaml.parseAllDocuments(source);
  expect(yaml.parseAll(source)).toStrictEqual(values);
  yaml.parse("x: " + "z".repeat(160_000));
  expect(
    events
      .filter((e) => e.type === "scalar")
      .map((e) => e.value)
      .toArray(),
  ).toStrictEqual(values);
  expect(docs.map((doc) => doc.get([])?.value)).toStrictEqual(values);
});

test("document insertion preserves shared object identity in mapping keys", () => {
  using yaml = new YAML();
  for (const key of [[], {}, new Date(0), new Uint8Array([1])]) {
    const graph = [key, new Map([[key, "found"]])];
    const doc = yaml.parseDocument("keep: unchanged\n");
    doc.set("graph", graph);
    const root = map(yaml.parse(doc.toString(), { mappings: "map" }));
    expect(root.get("keep")).toBe("unchanged");
    const nodes = sequence(root.get("graph"));
    expect(map(nodes[1]).get(nodes[0])).toBe("found");
  }
});

test("timestamp serialization round-trips instants representable with a four-digit year", () => {
  using yaml = new YAML();
  for (const year of [0, 1, 99, 100, 9999]) {
    const date = new Date(0);
    date.setUTCFullYear(year);
    expect(yaml.parse(stringify(date))).toStrictEqual(date);
  }
  for (const source of [
    "0000-01-01T00:00:00.000+23:59",
    "0000-01-01T00:00:00+01:00",
    "9999-12-31T23:59:59-01:00",
    "9999-12-31T23:59:59.999-23:59",
  ]) {
    const expected = new Date(source);
    expect(yaml.parse("!!timestamp " + source)).toStrictEqual(expected);
    expect(yaml.parse(stringify(expected))).toStrictEqual(expected);
  }
  for (const instant of ["-000001-12-31T00:00:59.999Z", "+010000-01-01T23:59:00.000Z"]) {
    expect(() => stringify(new Date(instant))).toThrow(TypeError);
  }
});

test("plain strings keep Unicode byte boundaries and fold only continuation lines", () => {
  using yaml = new YAML();
  for (const newline of ["\n", "\r\n"]) {
    const source = [
      "長いキー: abcdefgh🌸ijklmnop:tail#fragment  # comment",
      "flow: [first",
      "  second, third]",
      "block: first",
      "  second",
    ].join(newline);
    const expected = {
      長いキー: "abcdefgh🌸ijklmnop:tail#fragment",
      flow: ["first second", "third"],
      block: "first second",
    };
    expect(yaml.parse(source)).toStrictEqual(expected);
    expect(yaml.parse(new TextEncoder().encode(source))).toStrictEqual(expected);
  }
});

test("Unicode spans survive index block boundaries and reuse of the parser", () => {
  using yaml = new YAML();
  for (let padding = 0; padding < 32; padding++) {
    const key = "a".repeat(padding) + "🌸é雪";
    const source = key + ": [𐀀, café, 雪]";
    const document = yaml.parseDocument(source);
    const events = yaml.parseEvents(source);
    expect(yaml.parse("別: " + "値".repeat(256))).toEqual({ 別: "値".repeat(256) });
    expect(document.get([key, 2])?.value).toBe("雪");
    expect(document.get([key, 0])?.value).toBe("𐀀");
    expect(
      events
        .filter((event) => event.type === "scalar")
        .map((event) => event.value)
        .toArray(),
    ).toEqual([key, "𐀀", "café", "雪"]);
  }
});

test("public stream APIs maintain separate directives and anchors per document", () => {
  using yaml = new YAML();
  const input = [
    "%TAG !t! tag:one.example,2026:",
    "---",
    "value: &x !t!value first",
    "alias: *x",
    "...",
    "%TAG !t! tag:two.example,2026:",
    "---",
    "value: &x !t!value second",
    "alias: *x",
  ].join("\n");
  const bytes = new TextEncoder().encode(input);
  expect(yaml.parseAll(bytes)).toStrictEqual([
    { value: "first", alias: "first" },
    { value: "second", alias: "second" },
  ]);
  expect(
    yaml
      .parseEvents(bytes)
      .filter((e) => e.type === "scalar")
      .filter((e) => e.anchor === "x")
      .map((e) => e.tag)
      .toArray(),
  ).toStrictEqual(["tag:one.example,2026:value", "tag:two.example,2026:value"]);
  expect(yaml.parseAll("")).toStrictEqual([]);
  expect(() => yaml.parseAll("--- &a 1\n--- *a")).toThrow(YAMLParseError);
});

test("stringify preserves complex mappings, scalar types and shared references", () => {
  using yaml = new YAML();
  const cycle: { loop?: unknown } = {};
  cycle.loop = cycle;
  const mapping = new Map<unknown, unknown>([
    [[1, true], new Map([[false, "null"]])],
    ["first", cycle],
    ["second", cycle],
    ["unicode", "🗼\ntext"],
    ["big", 9007199254740993n],
  ]);
  const actual = map(yaml.parse(stringify(mapping), { mappings: "map", integers: "bigint" }));
  const [key, nested] = actual.entries().next().value!;
  expect(key).toStrictEqual([1n, true]);
  expect(nested).toStrictEqual(new Map([[false, "null"]]));
  expect(actual.get("first")).toBe(actual.get("second"));
  expect(map(actual.get("first")).get("loop")).toBe(actual.get("first"));
  expect(actual.get("big")).toBe(9007199254740993n);
  expect(actual.get("unicode")).toBe("🗼\ntext");
  expect(yaml.parse(stringify({ zero: -0, nan: NaN }))).toStrictEqual({ zero: -0, nan: NaN });
});

test("parse policies can process custom scalar tags, merges and key equality", () => {
  using yaml = new YAML();
  const customTags = [
    {
      tag: "!upper",
      resolve: (source: string) => yaml.parse(JSON.stringify(source.toUpperCase())),
    },
  ];
  const input = "a: !upper hello\nb: !upper world";
  expect(yaml.parse(input, { customTags })).toStrictEqual({ a: "HELLO", b: "WORLD" });
  const merge = "base: &a {x: 1, z: 0}\nchild: {z: 2, <<: *a}";
  const expected = { base: { x: 1, z: 0 }, child: { z: 2, x: 1 } };
  expect(yaml.parse(merge, { merge: true })).toStrictEqual(expected);
  expect(yaml.parse("&num 0xA: x\nalias: *num", { stringKeys: true })).toStrictEqual({
    "0xA": "x",
    alias: "0xA",
  });
  expect(() => yaml.parse("{[a]: b}", { stringKeys: true })).toThrow(YAMLParseError);
  expect(() =>
    yaml.parse("A: 1\na: 2", {
      mapKey: (key) => (typeof key === "string" ? key.toLowerCase() : key),
    }),
  ).toThrow(/Duplicate/);
});

test("flow folding preserves escaped whitespace next to folded line breaks", () => {
  using yaml = new YAML();
  expect(yaml.parse('"a\\   \n  b"')).toBe("a  b");
  expect(yaml.parse('"a\\\n \tb"')).toBe("ab");
  expect(yaml.parse("'a \t\n \n  b'")).toBe("a\nb");
});
