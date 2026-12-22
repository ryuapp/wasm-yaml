import { sequence } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import { stringify, YAML } from "wasm-yaml";
import { validUtf8PrefixLength } from "../src/runtime.ts";

test("string keys preserve spelling and JSON mapping keys must satisfy their schema", () => {
  using yaml = new YAML();
  expect(yaml.parse("{0x10: a}", { stringKeys: true })).toStrictEqual({ "0x10": "a" });
  expect(() =>
    yaml.parse('{label: "x"}', {
      schema: "json",
      customTags: [{ tag: "!label", default: true, test: /^label$/, resolve: () => 42 }],
    }),
  ).toThrow(/YAML JSON schema/);
});

test("a recursive value can be read but cannot serve as a structural mapping key", () => {
  using yaml = new YAML();
  const list = sequence(yaml.parse("&list [*list]"));
  expect(list[0]).toBe(list);
  expect(() => yaml.parse("? &list [*list]\n: value", { mappings: "map" })).toThrow(
    /Cyclic mapping keys/,
  );
});

test("lookup through inherited mappings enforces graph depth limits", () => {
  using yaml = new YAML({ version: "1.1" });
  const lines = ["base0: &level0 {color: blue}"];
  for (let depth = 1; depth <= 257; depth++) {
    lines.push(`base${depth}: &level${depth} {<<: *level${depth - 1}}`);
  }
  const doc = yaml.parseDocument(lines.join("\n"));
  expect(doc.getValue(["base2", "color"])).toBe("blue");
  expect(() => doc.getValue(["base257", "color"])).toThrow(/YAML alias depth limit/);
  const circular = yaml.parseDocument("base: &base {<<: *base}");
  expect(() => circular.getValue(["base", "color"])).toThrow(/Alias limit exceeded/);
});

test("the valid UTF-8 prefix includes the entire byte array for well-formed input", () => {
  for (const source of ["", "ø雪🙂"]) {
    const bytes = new TextEncoder().encode(source);
    expect(validUtf8PrefixLength(bytes)).toBe(bytes.length);
  }
});
test("tagged and anchored merge keys respect tag resolution and precedence", () => {
  using yaml = new YAML();
  expect(yaml.parse("{&k <<: {a: 1}}", { merge: true })).toStrictEqual({ a: 1 });
  expect(
    yaml.parse("{!!merge x: [{a: 1}, {a: 2, b: 3}]}", { merge: true, mappings: "map" }),
  ).toStrictEqual(
    new Map([
      ["a", 1],
      ["b", 3],
    ]),
  );
  expect(yaml.parse("{!merge x: {a: 1}}", { version: "1.0" })).toStrictEqual({ a: 1 });
  expect(() => yaml.parse("{!^missing x: 1}", { version: "1.0" })).toThrow(/no enclosing prefix/);
  expect(() => yaml.parse("!^missing x", { version: "1.0" })).toThrow(/no enclosing prefix/);
  expect(() => yaml.parse("{!missing!tag x: 1}", { merge: true })).toThrow(/tag handle/);
  expect(
    yaml.parseEvents("!!example x", { version: "1.0" }).find((e) => e.type === "scalar")?.tag,
  ).toBe("tag:private.yaml.org,2002:example");
});
test("key conversion handles null, NaN, anchored string keys and custom objects", () => {
  using yaml = new YAML();
  expect(yaml.parse("{null: x}")).toStrictEqual({ "": "x" });
  expect(yaml.parse("{.nan: x, .nan: y}", { uniqueKeys: false, mappings: "map" })).toStrictEqual(
    new Map([[NaN, "y"]]),
  );
  expect(yaml.parse("{&k 01: a, b: *k}", { stringKeys: true })).toStrictEqual({
    "01": "a",
    b: "01",
  });
  const data = Object.assign(Object.create({ hidden: 10 }), { own: 3 });
  const options = { customTags: [{ tag: "!record", resolve: () => data }], merge: true };
  expect(yaml.parse("{<<: !record x}", options)).toStrictEqual({ own: 3 });
  expect(yaml.parse("{!record x: y}", options)).toStrictEqual({ '{"own":3}': "y" });
  expect(() => yaml.parse("!!pairs [{<<: {}}]", { merge: true })).toThrow(/one key/);
  expect(() =>
    yaml.parse("[&x !empty a, *x]", { customTags: [{ tag: "!empty", resolve: () => undefined }] }),
  ).toThrow(/alias/i);
});
test("document selection retains anchor tags and reuses the legacy definition index", () => {
  using yaml = new YAML();
  expect(yaml.parseDocument("a: !!str # type\n  &x 123\nb: [*x]").getValue(["b"])).toStrictEqual([
    "123",
  ]);
  expect(
    yaml.parseDocument("a: &x 1\nb: &y 2\nc: [*x, *y]", { version: "1.0" }).getValue(["c"]),
  ).toStrictEqual([1, 2]);
  expect(
    yaml.parseDocument("a: {<<: {x: 1}}", { version: "1.1" }).getValue(["a", "absent"]),
  ).toBeUndefined();
});

test("implicit block keys and implicit flow pairs allow 1024 Unicode characters", () => {
  using yaml = new YAML();
  for (const unit of ["a", "雪", "🐈"]) {
    const key = unit.repeat(1024);
    expect(yaml.parse(`${key}: 1`)).toStrictEqual({ [key]: 1 });
    expect(yaml.parse(`[${key}: 1]`)).toStrictEqual([{ [key]: 1 }]);
    for (const long of [key + unit, key + " ", '"' + key + '"']) {
      expect(() => yaml.parse(`${long}: 1`)).toThrow();
      expect(() => yaml.parseEvents(`[${long}: 1]`).toArray()).toThrow();
    }
    expect(yaml.parse(`? ${key}${unit}\n: 1`)).toStrictEqual({ [key + unit]: 1 });
  }
});

test("serialization and block edits measure the emitted key including escapes", () => {
  using yaml = new YAML();
  for (const key of ["\x01".repeat(180), "a".repeat(1025), "🐈".repeat(1024)]) {
    const value = { [key]: 1 };
    expect(yaml.parse(stringify(value))).toStrictEqual(value);
    const edited = yaml.parseDocument("outer:\n  a: 0\n").set(["outer", key], 1);
    expect(edited.getValue(["outer", key])).toBe(1);
  }
});
