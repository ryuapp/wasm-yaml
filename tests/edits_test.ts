import { record, sequence } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import { YAML } from "wasm-yaml";

test("edited parsers have independent cursors and use offsets from their own source", () => {
  using yaml = new YAML();
  const original = yaml.parseDocument("a: 1\nb: 2 # keep\n");
  const cursor = original.events();
  expect(cursor.next().value?.type).toBe("stream-start");
  expect(original.rangeAt(["b"])).toStrictEqual([8, 9]);
  const edited = original.set(["a"], "longer");
  expect(edited.events().next().value?.type).toBe("stream-start");
  expect(cursor.next().value?.type).toBe("document-start");
  expect(edited).toBe(original);
  expect(edited.rangeAt(["b"])).toStrictEqual([13, 14]);
  expect(edited.comments).toStrictEqual([[15, 21]]);
  expect(edited.unset(["a"]).toString()).toBe("b: 2 # keep\n");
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
  expect(() => parser.unset(["base"])).toThrow(RangeError);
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
    const edit = value === undefined ? parser.unset(path) : parser.set(path, value);
    expect(edit).toBeTruthy();
    const result = edit.toString();
    expect(edit).toBe(parser);
    expect(yaml.parse(result), result).toStrictEqual(expected);
  });
}

test("edit preserves unaffected source bytes and uses original document offsets", () => {
  using yaml = new YAML();
  const source =
    "\uFEFF名前: 値\r\n---\r\nserver:\r\n  host: local # keep\r\n  port: 80 # remove\r\n";
  const bytes = new TextEncoder().encode(source);
  const [parser, second] = yaml.parseAllDocuments(bytes);
  const edit = second.unset(["server", "port"]);
  expect(edit).toBeTruthy();
  const expected = source.replace("  port: 80 # remove\r\n", "");
  expect(parser.toString() + edit.toString()).toBe(expected);
  expect(bytes).toStrictEqual(new TextEncoder().encode(source));
  expect(parser.events().next().value?.type).toBe("stream-start");
  const unchanged = parser.toString();
  expect(parser.unset(["missing"]).toString()).toBe(unchanged);
  expect(parser.set(["名前", "nested"], 1).toString()).toBe(unchanged);
});

test("legacy line breaks preserve neighboring entries", () => {
  using yaml = new YAML();
  const source = "a: 1\u0085b: 2\u0085c: 3\u0085";
  const parser = yaml.parseDocument(source, { version: "1.1" });
  const removed = parser.unset(["b"]);
  expect(removed.toString()).toBe("a: 1\u0085c: 3\u0085");
  const added = removed.set(["d"], 4);
  expect(added.toString()).toBe("a: 1\u0085c: 3\u0085d: 4\u0085");
});

test("set creates a live entry and unset removes it on the same document", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("server:\n  host: local\n  unused: &empty\n");
  doc.unset(["server", "unused"]);
  doc.set(["server", "port"], 8080);
  const port = doc.get(["server", "port"])!;
  port.comment = " prod";
  doc.set(["server", "port"], 90);
  expect(port.value).toBe(90);
  expect(doc.toString()).toBe("server:\n  host: local\n  port: 90 # prod\n");
  doc.unset(["server", "port"]);
  expect(doc.get(["server", "port"])).toBeUndefined();
  expect(doc.toString()).toBe("server:\n  host: local\n");
});

test("nodes set and unset children relative to their own path", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("server:\n  host: local # keep\nports: [80]\n");
  const server = doc.get("server")!;
  server.set("port", 90).set("port", 8080);
  expect(doc.getValue(["server", "port"])).toBe(8080);
  const port = doc.get("server")?.get("port");
  expect(port?.value).toBe(8080);
  port!.value = 443;
  expect(server.get("port")?.value).toBe(443);
  server.unset("port");
  expect(server.get("port")).toBeUndefined();
  doc.get("ports")!.set(1, 443).unset(0);
  expect(doc.get("ports")?.get(0)?.value).toBe(443);
  expect(doc.toString()).toBe("server:\n  host: local # keep\nports: [443]\n");
  doc.unset("server");
  expect(() => server.set("port", 80)).toThrow(/no longer exists/);
  doc.set("server", {});
  doc.get("server")!.set("port", 90);
  expect(doc.getValue(["server", "port"])).toBe(90);
});
