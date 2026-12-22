import { record, sequence } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import { YAML } from "wasm-yaml";

test("core scalar tags validate their input and preserve special numbers", () => {
  using yaml = new YAML();
  expect(yaml.parse("[!!null '~', !!float '2', .inf]")).toStrictEqual([null, 2, Infinity]);
  for (const source of [
    "!!timestamp never",
    "!!float false",
    "!!seq x",
    "!!map x",
    "!!pairs {}",
    "!!set []",
    "!!binary {}",
  ])
    expect(() => yaml.parse(source)).toThrow(/tag/);
});
test("parse and document lookup reject tags on the wrong node kind", () => {
  using yaml = new YAML();
  for (const [node, key, error] of [
    ["!t!pairs {key: 1}", "key", /Expected a sequence/],
    ["!t!set [1]", 0, /Expected a mapping/],
    ["!t!binary [1]", 0, /Expected a scalar/],
    ["!t!int {key: 1}", "key", /Expected a scalar/],
  ] as const) {
    const source = `%TAG !t! tag:yaml.org,2002:\n---\nvalue: ${node}`;
    expect(() => yaml.parse(source)).toThrow(error);
    expect(() => yaml.parseDocument(source).get(["value", key])?.value).toThrow(error);
  }
});

test("default scalar tags match plain text and keep anchored results", () => {
  using yaml = new YAML();
  const tag = {
    tag: "!upper",
    default: true,
    test: /^a/g,
    resolve: (s: string) => s.toUpperCase(),
  };
  expect(
    yaml.parse("[&x abc, *x, 'abc', b]", {
      customTags: [{ tag: "!unused", default: true, resolve: String }, tag],
    }),
  ).toStrictEqual(["ABC", "ABC", "abc", "b"]);
  expect(() =>
    yaml.parse("!err x", {
      customTags: [{ tag: "!err", resolve: (_, fail) => fail("custom error") }],
    }),
  ).toThrow(/custom error/);
});
test("mapping key identity uses structure, binary and timestamp values", () => {
  using yaml = new YAML();
  for (const source of [
    "? {a: 1, b: 2}\n: one\n? {b: 2, a: 1}\n: two",
    "? !!timestamp 2020-01-01\n: a\n? !!timestamp 2020-01-01\n: b",
    "? !!binary YQ==\n: a\n? !!binary YQ==\n: b",
  ])
    expect(() => yaml.parse(source, { mappings: "map" })).toThrow(/Duplicate/);
  expect(
    yaml.parse("? {b: 2, a: 1}\n: x\n? {a: 1, b: 2}\n: y", { uniqueKeys: false }),
  ).toStrictEqual({ '{"a":1,"b":2}': "y" });
  expect(
    yaml.parse("? [x]\n: a\n? [x]\n: b", { uniqueKeys: false, mappings: "map" }),
  ).toStrictEqual(new Map([[["x"], "b"]]));
  expect(yaml.parse("? [1, true, 1]\n: x", { integers: "bigint" })).toStrictEqual({
    "1,true,1": "x",
  });
  expect(() => yaml.parse("{'1': first, 1: second}")).toThrow(/collide/);
  expect(() => yaml.parse("{x: first, x: second}", { merge: true })).toThrow(/Duplicate/);
});
test("string keys retain aliased scalar spelling and reject a collection alias", () => {
  using yaml = new YAML();
  expect(yaml.parse("[{&k 0x10: a}, {*k : b}]", { stringKeys: true })).toStrictEqual([
    { "0x10": "a" },
    { "0x10": "b" },
  ]);
  expect(() => yaml.parse("[&k [a], {*k : b}]", { stringKeys: true })).toThrow(
    /scalar mapping key/,
  );
});
test("ordered collections preserve scalar entries, alias identity and map output", () => {
  using yaml = new YAML();
  const [first, second] = sequence(yaml.parse("[&x !!omap [a, {b: 2}], *x]"));
  expect(first).toStrictEqual(
    new Map([
      ["a", null],
      ["b", 2],
    ]),
  );
  expect(first).toBe(second);
  expect(yaml.parse("!!pairs [null, a]")).toStrictEqual([{ "": null }, { a: null }]);
  expect(yaml.parse("!!pairs [null, a]", { mappings: "map" })).toStrictEqual([
    new Map([[null, null]]),
    new Map([["a", null]]),
  ]);
  expect(() => yaml.parse("!!pairs [[a]]")).toThrow(/scalar or a mapping/);
  expect(yaml.parse("[&x {3: y}, !!omap [*x]]")).toHaveProperty([1], new Map([[3, "y"]]));
});
test("document lookup handles sets, ordered maps, pairs and projected keys", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument(
    "s: !!set {x: null}\no: !!omap [a, {b: 2}]\np: !!pairs [null, value]\nk: {? [1, 2]: a, ? {x: 1}: b, null: c}",
  );
  for (const [path, value] of [
    [["s", "x"], undefined],
    [["o", "a"], null],
    [["o", "a", "x"], undefined],
    [["o", "b"], 2],
    [["o", "x"], undefined],
    [["p", 0], { "": null }],
    [["p", 0, ""], undefined],
    [["p", 1, "other"], undefined],
    [["p", 1, "value", "x"], undefined],
    [["k"], { "1,2": "a", '{"x":1}': "b", "": "c" }],
    [["k", ""], "c"],
  ] as const)
    expect(doc.get(path)?.value).toStrictEqual(value);
  for (const [source, error] of [
    ["!!seq scalar", /Expected a sequence/],
    ["!!map scalar", /Expected a mapping/],
    ["!!omap [{a: 1,b: 2}]", /one key/],
  ] as const)
    expect(() => yaml.parseDocument(source).get([])?.value).toThrow(error);
  expect(() => yaml.parseDocument("!!omap [{a: 1, b: 2}]").get("a")).toThrow(/one key/);
  const dates = yaml.parseDocument("!!timestamp 2020-01-01: start");
  expect(dates.get(JSON.stringify(new Date("2020-01-01")))?.value).toBe("start");
  expect(yaml.parseDocument("!!pairs [{a: 1}]").get(0)?.value).toStrictEqual({ a: 1 });
  expect(yaml.parseDocument("!s^eq [!^tr 42]", { version: "1.0" }).get(0)?.value).toBe("42");
});
test("document lookup follows YAML 1.1 merge precedence and YAML 1.0 anchors", () => {
  using yaml = new YAML({ version: "1.1" });
  const doc = yaml.parseDocument(
    "a: &a {a: 1, shared: first}\nb: &b {b: 2, shared: second}\nc: {<<: [*a, *b]}\nd: {<<: *a}",
  );
  expect(record(doc.get("c")?.value).b).toBe(2);
  expect(record(doc.get("c")?.value).shared).toBe("first");
  expect(record(doc.get("d")?.value).a).toBe(1);
  expect(record(doc.get("c")?.value).missing).toBe(undefined);
  for (const base of ["!!pairs [x]", "!!omap [x]", "!!set {x: null}", "1"]) {
    const source = "a: {<<: " + base + "}";
    expect(() => yaml.parseDocument(source).get("a")?.value).toThrow(/Merge sources/);
    expect(() => yaml.parse(source)).toThrow(/Merge sources/);
  }
  expect(
    yaml.parseDocument("a: &x [42]\nb: [*x]", { version: "1.0" }).get(["b"])?.value,
  ).toStrictEqual([[42]]);
});
