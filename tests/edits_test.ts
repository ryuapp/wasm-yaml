import { record, sequence } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import { YAML } from "wasm-yaml";

test("numeric mapping keys and their quoted spellings select distinct entries", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument('0x10: a\n"0x10": b\n"16": c\n');
  expect(doc.get(16)?.value).toBe("a");
  expect(doc.get("0x10")?.value).toBe("b");
  expect(doc.get("16")?.value).toBe("c");
  expect(doc.get([16])?.range).toStrictEqual([6, 7, 8]);
  expect(doc.get(["0x10"])?.range).toStrictEqual([16, 17, 18]);
  doc.get("0x10")!.lineComment = " quoted";
  doc.set("0x10", "new").set(16, "number");
  expect(doc.toString()).toBe('0x10: number\n"0x10": new # quoted\n"16": c\n');
  expect(doc.delete("0x10")).toBe(true);
  expect(doc.delete(16)).toBe(true);
  expect(doc.toString()).toBe('"16": c\n');
  doc.set(16, "added");
  expect(doc.get([16])?.value).toBe("added");
  expect(doc.get(["16"])?.value).toBe("c");
});

test("document paths resolve scalar tags, NaN and projected keys consistently", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument('rows: [{!!int "16": a, !!str 16: b, .nan: c, ~: d, True: e}]');
  const row = doc.get(["rows", 0])!;
  expect(row.get(16)?.value).toBe("a");
  expect(row.get("16")?.value).toBe("b");
  expect(row.get(NaN)?.value).toBe("c");
  expect(row.get("")?.value).toBe("d");
  expect(row.get("true")?.value).toBe("e");
  row.set(16, "number").delete(NaN);
  expect(doc.toString()).toBe('rows: [{!!int "16": number, !!str 16: b, ~: d, True: e}]');
  const projected = yaml.parseDocument('~: first\n"": second\n');
  expect(projected.get("")?.value).toBe("second");
  projected.delete("");
  expect(projected.toString()).toBe("~: first\n");
  const alias = yaml.parseDocument("key: &k abc\n*k : old\n0x10: last\n");
  expect(alias.get("abc")).toBeUndefined();
  expect(alias.set(16, "new").toString()).toBe("key: &k abc\n*k : old\n0x10: new\n");
});

test("replacing tagged values retains comments and anchors in source order", () => {
  using yaml = new YAML();
  for (const [source, expected] of [
    ["x: !!int # memo\n  1\n", "x: # memo\n  2\n"],
    ["x: !!seq # memo\n- 1\n", "x: # memo\n  2\n"],
    ["x: !!int # 注記\r\n  &a 1\r\n", "x: # 注記\r\n  &a 2\r\n"],
    ["x: &a # memo\n  !!int 1\n", "x: &a # memo\n  2\n"],
    ["x: !!str # memo\n  &a\n", "x: # memo\n  &a 2\n"],
    ["x: &a # memo\n  !!str\n", "x: &a # memo\n  2\n"],
  ]) {
    const alias = source.includes("&a") ? "y: *a\n" : "";
    const doc = yaml.parseDocument(source + alias);
    doc.set("x", 2);
    expect(doc.toString()).toBe(expected + alias);
    if (alias) expect(doc.get(["y"])?.value).toBe(2);
  }
  const doc = yaml.parseDocument("x: !!int &a # first\n  # second\n  1\n");
  doc.get("x")!.value = 2;
  expect(doc.toString()).toBe("x: &a # first\n  # second\n  2\n");
});

test("edited built-ins retain their types when the secondary tag handle is overridden", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("%TAG !! !local-\n---\nx: 1\nkeep: !!int 2\n");
  const x = new Uint8Array([97]);
  const extra = { date: new Date(0), keys: new Set(["one"]) };
  doc.set("x", x);
  doc.set("extra", extra);
  expect(doc.toString()).toContain('!<tag:yaml.org,2002:binary> "YQ=="');
  expect(yaml.parse(doc.toString())).toStrictEqual({ x, keep: "2", extra });
  const other = yaml.parseDocument("%TAG !app! !local-\n---\nx: 1\n");
  expect(other.set("x", x).toString()).toContain('!!binary "YQ=="');
});

test("edited parsers have independent cursors and use offsets from their own source", () => {
  using yaml = new YAML();
  const original = yaml.parseDocument("a: 1\nb: 2 # keep\n");
  const cursor = original.events();
  expect(cursor.next().value?.type).toBe("stream-start");
  expect(original.get(["b"])?.range).toStrictEqual([8, 9, 17]);
  const edited = original.set(["a"], "longer");
  expect(edited.events().next().value?.type).toBe("stream-start");
  expect(cursor.next().value?.type).toBe("document-start");
  expect(edited).toBe(original);
  expect(edited.get(["b"])?.range).toStrictEqual([13, 14, 22]);
  expect(edited.comments).toStrictEqual([[15, 21]]);
  expect(edited.delete(["a"])).toBe(true);
  expect(edited.toString()).toBe("b: 2 # keep\n");
  expect(original.toString()).toBe("b: 2 # keep\n");
});

test("edits preserve alias targets and reject deleting an anchor still in use", () => {
  using yaml = new YAML();
  const source = "base: &a1 original\nreplacement: &root old\ncopy: *a1\nsecond: *root";
  const parser = yaml.parseDocument(source);
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  const shared = { key: 1 };
  cyclic.push(shared, shared);
  const result = parser.set(["replacement"], cyclic).toString();
  const doc = record(yaml.parse(result));
  expect(doc.copy).toBe("original");
  expect(doc.replacement).toBe(doc.second);
  const replacement = sequence(doc.replacement);
  expect(replacement[0]).toBe(doc.replacement);
  expect(replacement[1]).toBe(replacement[2]);
  expect(() => parser.delete(["base"])).toThrow(RangeError);
});

const cases: [string, (string | number)[], unknown, unknown][] = [
  ["", ["server", "port"], 8080, { server: { port: 8080 } }],
  ["# dev", [], "hello", "hello"],
  ["---", [], "...", "..."],
  ["? key\nnext: 1", ["key"], 2, { key: 2, next: 1 }],
  ["a: !!str 12\nb: 0", ["a"], 12, { a: 12, b: 0 }],
  ["a: &old !!str 12\nb: *old", ["a"], 12, { a: 12, b: 12 }],
  ["a:\n- 1\nnext: 2", ["a"], 3, { a: 3, next: 2 }],
  ["{x: [a: 1]}", ["x", 0, "b"], 2, { x: [{ a: 1, b: 2 }] }],
  ["server: {host: local, port: 80}", ["server", "port"], undefined, { server: { host: "local" } }],
  ["server:\n  host: local\n  port: 80\n", ["server", "host"], undefined, { server: { port: 80 } }],
  ["server:\n  port: 80\n", ["server", "port"], undefined, { server: {} }],
  ["- a: 1\n  b: 2\n  c: 3\n", [0, "a"], undefined, [{ b: 2, c: 3 }]],
  ["a:\n  b:\n  - 1\n", ["a", "b", 0], undefined, { a: { b: [] } }],
  ["a: [one, two, three,]", ["a", 1], undefined, { a: ["one", "three"] }],
  ["a: [{b: 1}, {b: 2}]", ["a", 1, "b"], 3, { a: [{ b: 1 }, { b: 3 }] }],
  [
    "server:\n  host: local # keep\nother: ok\n",
    ["server", "port"],
    80,
    { server: { host: "local", port: 80 }, other: "ok" },
  ],
  ["server: {}\n", ["server", "ports", 0], 80, { server: { ports: [80] } }],
  ["items: [1, ]", ["items", 1], { a: [2, 3] }, { items: [1, { a: [2, 3] }] }],
  ["a: # empty\nb: 2", ["a"], "yes", { a: "yes", b: 2 }],
  ["a: |\n  hi\nb: 2", ["a"], 1, { a: 1, b: 2 }],
  ["-\n- 2", [0], 1, [1, 2]],
  ["{a, b: 2}", ["a"], 1, { a: 1, b: 2 }],
  ["{a: 1, b: 2}", ["a"], undefined, { b: 2 }],
  ["? key\n: value\nnext: 2\n", ["key"], undefined, { next: 2 }],
  ["- first\n- last", [2], "third", ["first", "last", "third"]],
  [
    "base: &base {port: 80}\nservice: *base",
    ["service"],
    { port: 90 },
    { base: { port: 80 }, service: { port: 90 } },
  ],
];

for (const [source, path, value, expected] of cases) {
  test(`edit ${JSON.stringify(path)} in ${JSON.stringify(source)}`, () => {
    using yaml = new YAML();
    const parser = yaml.parseDocument(source);
    if (value === undefined) expect(parser.delete(path)).toBe(true);
    else expect(parser.set(path, value)).toBe(parser);
    const result = parser.toString();
    expect(yaml.parse(result), result).toStrictEqual(expected);
  });
}

test("edit preserves unaffected source bytes and uses original document offsets", () => {
  using yaml = new YAML();
  const source =
    "\uFEFF名前: 値\r\n---\r\nserver:\r\n  host: local # keep\r\n  port: 80 # remove\r\n";
  const bytes = new TextEncoder().encode(source);
  const [parser, second] = yaml.parseAllDocuments(bytes);
  expect(second.delete(["server", "port"])).toBe(true);
  const expected = source.replace("  port: 80 # remove\r\n", "");
  expect(parser.toString() + second.toString()).toBe(expected);
  expect(bytes).toStrictEqual(new TextEncoder().encode(source));
  expect(parser.events().next().value?.type).toBe("stream-start");
  const unchanged = parser.toString();
  expect(parser.delete(["missing"])).toBe(false);
  expect(parser.toString()).toBe(unchanged);
  expect(parser.set(["名前", "nested"], 1).toString()).toBe(unchanged);
});

test("legacy line breaks preserve neighboring entries", () => {
  using yaml = new YAML();
  const source = "a: 1\u0085b: 2\u0085c: 3\u0085";
  const parser = yaml.parseDocument(source, { version: "1.1" });
  expect(parser.delete(["b"])).toBe(true);
  expect(parser.toString()).toBe("a: 1\u0085c: 3\u0085");
  const added = parser.set(["d"], 4);
  expect(added.toString()).toBe("a: 1\u0085c: 3\u0085d: 4\u0085");
});

test("set creates a live entry and delete removes it on the same document", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("server:\n  host: local\n  unused: &empty\n");
  expect(doc.has(["server", "unused"])).toBe(true);
  expect(doc.delete(["server", "unused"])).toBe(true);
  expect(doc.has(["server", "unused"])).toBe(false);
  doc.set(["server", "port"], 8080);
  expect(doc.has(["server", "port"])).toBe(true);
  const port = doc.get(["server", "port"])!;
  port.lineComment = " prod";
  doc.set(["server", "port"], 90);
  expect(port.value).toBe(90);
  expect(doc.toString()).toBe("server:\n  host: local\n  port: 90 # prod\n");
  doc.delete(["server", "port"]);
  expect(doc.get(["server", "port"])).toBeUndefined();
  expect(doc.toString()).toBe("server:\n  host: local\n");
});

test("nodes set and delete children relative to their own path", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("server:\n  host: local # keep\nports: [80]\n");
  const server = doc.get("server")!;
  server.set("port", 90).set("port", 8080);
  expect(doc.get(["server", "port"])?.value).toBe(8080);
  const port = doc.get("server")?.get("port");
  expect(port?.value).toBe(8080);
  port!.value = 443;
  expect(server.get("port")?.value).toBe(443);
  expect(server.has("port")).toBe(true);
  expect(server.delete("port")).toBe(true);
  expect(server.has("port")).toBe(false);
  expect(server.delete("port")).toBe(false);
  expect(server.get("port")).toBeUndefined();
  const ports = doc.get("ports")!;
  expect(ports.set(1, 443).delete(0)).toBe(true);
  expect(ports.has(0)).toBe(true);
  expect(ports.has(1)).toBe(false);
  expect(doc.get("ports")?.get(0)?.value).toBe(443);
  expect(doc.toString()).toBe("server:\n  host: local # keep\nports: [443]\n");
  doc.delete("server");
  expect(() => server.set("port", 80)).toThrow(/no longer exists/);
  doc.set("server", {});
  doc.get("server")!.set("port", 90);
  expect(doc.get(["server", "port"])?.value).toBe(90);
});
