import { expect, test } from "@rstest/core";
import { YAML } from "wasm-yaml";
import { applyEdit, SourceLines } from "../src/edits.ts";

test("edit ranges must align with UTF-8 boundaries", () => {
  const bytes = new TextEncoder().encode("éx");
  for (const range of [
    [NaN, 1],
    [0, 0.5],
    [-1, 0],
    [2, 0],
    [0, 4],
    [1, 2],
    [0, 1],
  ] as const)
    expect(() => applyEdit(bytes, [{ range, text: "y" }])).toThrow(/Invalid UTF-8 edit range/);
  expect(applyEdit(bytes, [{ range: [0, 2], text: "猫" }])).toBe("猫x");
});

test("line boundaries preserve byte order marks and legacy line breaks", () => {
  for (const br of ["\r", "\r\n", "\n", "\u0085", "\u2028", "\u2029"]) {
    const bytes = new TextEncoder().encode("\ufeffx" + br + "y");
    const lines = new SourceLines(bytes, true);
    expect(lines.start(4)).toBe(3);
    expect(lines.after(bytes.length - 1)).toBe(bytes.length - 1);
    expect(lines.newline(bytes.length - 1)).toBe(br);
  }
  expect(new SourceLines(new Uint8Array(), false).newline(0)).toBe("\n");
});

test("source-preserving edits handle implicit pairs, empty anchors and flow comments", () => {
  using yaml = new YAML();
  expect(yaml.parseDocument("[k: x]").unset([0, "k"]).toString()).toBe("[{}]");
  expect(yaml.parseDocument("{a: 1 # comma ,\n, b: 2}").unset(["a"]).getValue(["b"])).toBe(2);
  expect(yaml.parseDocument("{a: 1, # keep\n b: 2}").unset(["b"]).getValue(["a"])).toBe(1);
  expect(yaml.parseDocument("{a: 1}").unset(["a"]).toString()).toBe("{}");
  const empty = yaml.parseDocument("a: &key\n");
  expect(empty.set(["a"], 2).toString()).toBe("a: &key 2\n");
  expect(empty.unset(["a"]).getValue([]) instanceof Object).toBe(true);
  expect(empty.set(["a", 2], "no").toString()).toBe("{}\n");
  expect(empty.set(["a", 0], "item").getValue(["a"])).toStrictEqual(["item"]);
  expect(yaml.parseDocument("root").unset([]).getValue([])).toBe(null);
  expect(yaml.parseDocument("---").set([], 3).toString()).toBe("---\n3");
  expect(yaml.parseDocument("---\n...").set([], 3).toString()).toBe("---\n3\n...");
  expect(yaml.parseDocument("").getValue([])).toBe(undefined);
  expect(yaml.parseAllDocuments("abc")[0].getValue([])).toBe("abc");
  expect(() => yaml.parseDocument('"\\ud800": a').rangeAt(["a"])).toThrow(/Invalid YAML escape/);
});

test("double-quoted escape values must be Unicode scalar values", () => {
  using yaml = new YAML();
  for (const escaped of ["\\U00110000", "\\uDFFF"]) {
    expect(() => yaml.parse('"' + escaped + '"')).toThrow(/Invalid YAML escape/);
  }
});
