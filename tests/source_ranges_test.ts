import { expect, test } from "@rstest/core";
import { YAML } from "wasm-yaml";
import { applyEdit, SourceLines } from "../src/edits.ts";

test("node ranges use UTF-16 offsets in the current document", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("松: 🍣 # メモ\n");
  const node = doc.get("松")!;
  expect(node.range).toStrictEqual([3, 5, 11]);
  node.value = "お寿司";
  node.lineComment = " 夕飯";
  expect(node.range).toStrictEqual([3, 6, 12]);
  const [start, end, tail] = node.range;
  expect(doc.toString().slice(start, end)).toBe("お寿司");
  expect(doc.toString().slice(end, tail)).toBe(" # 夕飯\n");
});

test("node ranges distinguish values from trailing comments and line breaks", () => {
  using yaml = new YAML();
  for (const [source, key, range] of [
    ["a: 1\n\n  # c\nb: 2", "a", [3, 4, 12]],
    ["a: &empty # x\n", "a", [10, 10, 14]],
    ["- \n- 2", 0, [2, 2, 2]],
    ["a: [1 , 2 ] # c\n", "a", [3, 11, 16]],
    ["a: |-\n  x\n\nb: 2", "a", [3, 10, 10]],
    ["a: |+\n  test\n\nb: 2", "a", [3, 14, 14]],
    ["a: |\n  x", "a", [3, 8, 8]],
    ["a: |\n\n\n", "a", [3, 6, 6]],
    ["a: |\n  hi\n  \n", "a", [3, 10, 10]],
    ["a: |\n  hi\n    \n", "a", [3, 15, 15]],
    ["#hi\n---\n", [], [7, 7, 7]],
    ["---  #hi\n", [], [5, 5, 9]],
    ["a:\n  k: 1 # cc\n  # after\nb: 4", "a", [5, 15, 25]],
    ["a:\n  - foo\n  - bar\nb: 4", "a", [5, 19, 19]],
    ["'🍣' # comment\r\n", [], [0, 4, 16]],
  ] as const) {
    expect(yaml.parseDocument(source).get(key)?.range, source).toStrictEqual(range);
  }
});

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
  const implicit = yaml.parseDocument("[k: x]");
  expect(implicit.delete([0, "k"])).toBe(true);
  expect(implicit.toString()).toBe("[{}]");
  const comma = yaml.parseDocument("{a: 1 # comma ,\n, b: 2}");
  expect(comma.delete(["a"])).toBe(true);
  expect(comma.get(["b"])?.value).toBe(2);
  const comment = yaml.parseDocument("{a: 1, # keep\n b: 2}");
  expect(comment.delete(["b"])).toBe(true);
  expect(comment.get(["a"])?.value).toBe(1);
  const flow = yaml.parseDocument("{a: 1}");
  expect(flow.delete(["a"])).toBe(true);
  expect(flow.toString()).toBe("{}");
  const empty = yaml.parseDocument("a: &key\n");
  expect(empty.set(["a"], 2).toString()).toBe("a: &key 2\n");
  expect(empty.delete(["a"])).toBe(true);
  expect(empty.get([])?.value instanceof Object).toBe(true);
  expect(empty.set(["a", 2], "no").toString()).toBe("{}\n");
  expect(empty.set(["a", 0], "item").get(["a"])?.value).toStrictEqual(["item"]);
  const root = yaml.parseDocument("root");
  expect(root.delete([])).toBe(true);
  expect(root.get([])?.value).toBe(null);
  expect(yaml.parseDocument("---").set([], 3).toString()).toBe("---\n3");
  expect(yaml.parseDocument("---\n...").set([], 3).toString()).toBe("---\n3\n...");
  expect(yaml.parseDocument("").get([])?.value).toBe(undefined);
  expect(yaml.parseAllDocuments("abc")[0].get([])?.value).toBe("abc");
  expect(() => yaml.parseDocument('"\\ud800": a').get(["a"])?.range).toThrow(/Invalid YAML escape/);
});

test("double-quoted escape values must be Unicode scalar values", () => {
  using yaml = new YAML();
  for (const escaped of ["\\U00110000", "\\uDFFF"]) {
    expect(() => yaml.parse('"' + escaped + '"')).toThrow(/Invalid YAML escape/);
  }
});
