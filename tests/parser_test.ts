import { record, sequence } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import { stringify, YAML, YAMLParseError } from "wasm-yaml";

test("flow closers in block values require a deeper indent even after a trailing comma", () => {
  using yaml = new YAML();
  for (const comma of ["", ","]) {
    const source = "schema:\n  enum: [\n    red, # first\n    blue" + comma + "\n";
    expect(() => yaml.parse(source + "  ]")).toThrow(YAMLParseError);
    expect(yaml.parse(source + "   ]")).toStrictEqual({ schema: { enum: ["red", "blue"] } });
  }
});

test("nested collections preserve quoted text, tags and shared references", () => {
  using yaml = new YAML();
  const source = `items: [{"松": '🍣', "empty": ""}, ["a\\nb", 'it''s', !!str 42]]
saved: &ref ["true", {port: 80}]
copy: *ref`;
  for (const input of [source, new TextEncoder().encode(source)]) {
    const result = record(yaml.parse(input));
    expect(result.items).toStrictEqual([{ 松: "🍣", empty: "" }, ["a\nb", "it's", "42"]]);
    expect(result.saved).toStrictEqual(["true", { port: 80 }]);
    expect(result.copy).toBe(result.saved);
    expect(
      yaml.parse(input, { customTags: [{ tag: "!unused", resolve: () => null }] }),
    ).toStrictEqual(result);
  }
  expect(() => yaml.parse(`[{"a": 1, 'a': 2}]`)).toThrow(/Duplicate YAML mapping key/);
});

test("quoted and folded text preserve escapes and whitespace across SIMD boundaries", () => {
  using yaml = new YAML();
  using legacy = new YAML({ version: "1.1" });
  for (let n = 0; n <= 33; n++) {
    const prefix = "a".repeat(n);
    const suffix = "松🍣".repeat(5);
    const spaces = " ".repeat(n);
    expect(yaml.parse(`"${prefix}\\n${suffix}\\L\\P"`)).toBe(`${prefix}\n${suffix}\u2028\u2029`);
    expect(yaml.parse(`'${prefix}''${suffix}'`)).toBe(`${prefix}'${suffix}`);
    expect(yaml.parse(`x: a${prefix}${spaces}\t\r\n  ${suffix}`)).toStrictEqual({
      x: `a${prefix} ${suffix}`,
    });
    expect(yaml.parse(`|-\r\n  a${prefix}\r\n  ${suffix}\r\n`)).toBe(`a${prefix}\n${suffix}`);
    expect(legacy.parse(`"a${prefix}\u0085  ${suffix}"`)).toBe(`a${prefix} ${suffix}`);
    expect(yaml.parse(`# ${prefix}\nkey: ${suffix}`)).toStrictEqual({ key: suffix });
  }
});

test("only tabs inside the leading indentation are rejected across SIMD boundaries", () => {
  using yaml = new YAML();
  for (let n = 0; n <= 33; n++) {
    const pad = " ".repeat(n);
    const indent = pad + "\t" + " ".repeat(33 - n);
    expect(() => yaml.parse(`root:\n${indent}key: 1`)).toThrow(YAMLParseError);
    expect(yaml.parse(`-${indent}key: 1`)).toStrictEqual([{ key: 1 }]);
  }
});

test("plain scalars and separation survive every SIMD lane boundary", () => {
  using yaml = new YAML();
  for (let n = 1; n <= 33; n++) {
    const key = "k".repeat(n);
    const gap = " ".repeat(n);
    const value = "x".repeat(n) + ":a#b東京🍣";
    const source = `${key}:${gap}${value}\t# comment\r\nnext: ok\n`;
    expect(yaml.parse(source)).toStrictEqual({ [key]: value, next: "ok" });
    expect(yaml.parse(`root:\n${gap}${key}: ${value}`)).toStrictEqual({ root: { [key]: value } });
    expect(yaml.parse(key)).toBe(key);
  }
});

test("document APIs separate stream selection from path edits", () => {
  const yaml = new YAML();
  const source =
    "\uFEFF# 最初\r\nname: |-\r\n  ---\r\n...\r\n%YAML 1.1\r\n---\r\nflag: yes # keep\r\n";
  expect(() => yaml.parseDocument(source)).toThrow(YAMLParseError);
  expect(yaml.parseAllDocuments("# empty")).toStrictEqual([]);
  expect(yaml.parseDocument("# empty").toString()).toBe("# empty");
  const single = yaml.parseDocument("flag: yes", { version: "1.1" });
  const docs = yaml.parseAllDocuments(new TextEncoder().encode(source));
  yaml[Symbol.dispose]();
  expect(single.get(["flag"])?.value).toBe(true);
  expect(docs.length).toBe(2);
  expect(docs.map((doc) => doc.toString()).join("")).toBe(source);
  expect(docs[0].get(["name"])?.value).toBe("---");
  expect(docs[1].get(["flag"])?.value).toBe("yes");
  const [start, end] = docs[1].get("flag")!.range;
  expect(docs[1].toString().slice(start, end)).toBe("yes");
  const updated = docs[1].set(["flag"], false);
  expect(docs[0].toString() + updated.toString()).toBe(source.replace("flag: yes", "flag: false"));
  expect(docs[1].get(["flag"])?.value).toBe(false);
  expect(updated.delete(["flag"])).toBe(true);
  expect(updated.get(["flag"])?.value).toBe(undefined);
  expect(() => yaml.parseAllDocuments("a")).toThrow(TypeError);
});

test("sequence lookups can change direction across arrays, documents and edited snapshots", () => {
  using yaml = new YAML();
  const [p, second] = yaml.parseAllDocuments(
    "左: &seq [零, 一, 二]\n右: [三, 四]\n同: *seq\n---\n左: [五]\n",
  );
  expect(p.get(["左", 2])?.value).toBe("二");
  expect(p.get(["右", 1])?.value).toBe("四");
  expect(sequence(p.get("同")?.value)[0]).toBe("零");
  expect(p.get(["左", 999999])?.value).toBe(undefined);
  expect(second.get(["左", 0])?.value).toBe("五");
  expect(second.get(["左", 1])?.value).toBe(undefined);
  expect(p.get(["左", 0])?.range).toStrictEqual([9, 10, 10]);
  expect(p.delete(["左", 0])).toBe(true);
  const edited = p.set(["左", 2], "新");
  expect(edited.get(["左"])?.value).toStrictEqual(["一", "二", "新"]);
  expect(sequence(edited.get("同")?.value)[2]).toBe("新");
  expect(p.get(["左", 0])?.value).toBe("一");
});

test("get reads typed values from the selected document without consuming events", () => {
  using yaml = new YAML();
  const docs = yaml.parseAllDocuments(
    'server: &s {ports: [0x50, "80", null]}\ncopy: *s\n---\nserver: false',
  );
  const [parser, second] = docs;
  expect(parser.get(["server", "ports", 0])?.value).toBe(80);
  expect(sequence(record(parser.get("copy")?.value).ports)[1]).toBe("80");
  expect(parser.get(["server", "ports", 2])?.value).toBe(null);
  for (const path of [["server", "ports", 3], ["server", "ports", "length"], ["toString"]]) {
    expect(parser.get(path)?.value).toBe(undefined);
  }
  expect(second.get([])?.value).toStrictEqual({ server: false });
  expect(docs[2]).toBe(undefined);
  expect(parser.events().next().value?.type).toBe("stream-start");
  parser.set(["server", "ports", 0], 90);
  expect(sequence(record(parser.get("copy")?.value).ports)[0]).toBe(90);
  expect(parser.get(["server", "ports", 0])?.value).toBe(90);
});

test("get uses the configured version and honors declared tag handles", () => {
  using yaml = new YAML();
  const parser = yaml.parseDocument(
    "%YAML 1.1\n%TAG !t! tag:yaml.org,2002:\n---\na: yes\nb: !t!str 80\n",
  );
  expect(parser.get(["a"])?.value).toBe("yes");
  expect(parser.get(["b"])?.value).toBe("80");
});

test("get skips unrelated values, including inside merge sources and tagged collections", () => {
  using yaml = new YAML({ version: "1.1" });
  const parser = yaml.parseDocument(
    "base: &base {port: 80, invalid: !!int x}\nserver: {<<: *base}\n" +
      "override: {<<: *base, port: 90}\nlist: [!!int x, 12]\n" +
      "ordered: !!omap [{a: !!int x}, {b: 2}]\npairs: !!pairs [{a: !!int x}, {b: 3}]",
  );
  expect(parser.get(["server", "port"])).toBeUndefined();
  expect(() => parser.get("server")?.value).toThrow(YAMLParseError);
  expect(parser.get(["override", "port"])?.value).toBe(90);
  expect(parser.get(["list", 1])?.value).toBe(12);
  expect(parser.get(["ordered", "b"])?.value).toBe(2);
  expect(parser.get(["pairs", 1, "b"])?.value).toBe(3);
  expect(parser.get(["missing"])?.value).toBe(undefined);
  expect(() => parser.get(["base"])?.value).toThrow(YAMLParseError);
  expect(() => parser.get([])?.value).toThrow(YAMLParseError);
});

test("get resolves external anchors, including cycles and enclosing scalar tags", () => {
  using yaml = new YAML();
  const parser = yaml.parseDocument("number: !!str &n 80\nroot: &root {items: [*root, *n]}");
  const items = sequence(parser.get(["root", "items"])?.value);
  expect(record(items[0]).items).toBe(items);
  expect(items[1]).toBe("80");
});

test("parsers from one YAML instance keep their records across reuse and disposal", () => {
  const yaml = new YAML({ version: "1.1" });
  const input = new TextEncoder().encode("name: first # keep\n");
  const first = yaml.parseDocument(input);
  input.fill(0);
  expect(first.events().next().value?.type).toBe("stream-start");
  const edited = first.set(["name"], "new");
  const other = yaml.parseDocument("name: second", { version: "1.2" });
  yaml.parse("large: " + "x".repeat(200000));
  yaml[Symbol.dispose]();
  expect(() => yaml.parseDocument("")).toThrow(TypeError);
  expect(first.events().find((e) => e.type === "document-start")?.version).toBe("1.1");
  expect(other.events().find((e) => e.type === "document-start")?.version).toBe("1.2");
  expect(first.get(["name"])?.range).toStrictEqual([6, 9, 17]);
  expect(first.comments).toStrictEqual([[10, 16]]);
  expect(first.toString()).toBe("name: new # keep\n");
  expect(edited.get(["name"])?.range).toStrictEqual([6, 9, 17]);
  expect(other.set(["name"], "third").toString()).toBe("name: third");
});

test("node.range selects source text by scalar key and sequence index independently of iteration", () => {
  using yaml = new YAML();
  const bytes = new TextEncoder().encode(
    '名前: 値\r\nservers:\r\n  - {"p\\u006frt": "80", ports: [80, 81]} # local\r\n---\r\nport: 90\r\n',
  );
  const docs = yaml.parseAllDocuments(bytes);
  const parser = docs[0];
  function slice(path: (string | number)[], documentIndex = 0) {
    const doc = docs[documentIndex];
    const range = doc?.get(path)?.range;
    return range && doc.toString().slice(range[0], range[1]);
  }
  expect(slice(["servers", 0, "port"])).toBe('"80"');
  expect(slice(["servers", 0, "ports"])).toBe("[80, 81]");
  expect(slice(["servers", 0, "ports", 1])).toBe("81");
  expect(slice(["名前"])).toBe("値");
  expect(slice(["port"], 1)).toBe("90");
  expect(slice([], 1)?.trimEnd()).toBe("port: 90");
  expect(slice([], 2)).toBe(undefined);
  expect(slice(["servers", "0"])).toBe(undefined);
  expect(slice(["servers", -1])).toBe(undefined);
  expect(slice(["servers", 1])).toBe(undefined);
  expect(slice(["servers", 0, "missing"])).toBe(undefined);
  expect(parser.events().next().value?.type).toBe("stream-start");
});

test("node.range selects the alias spelling without traversing its target", () => {
  using yaml = new YAML();
  const source = "base: &base {port: 80}\nserver: *base\n";
  const parser = yaml.parseDocument(source);
  const range = parser.get("server")!.range;
  expect(range).toBeTruthy();
  expect(source.slice(range[0], range[1])).toBe("*base");
  expect(parser.get(["server", "port"])?.range).toBe(undefined);
});

test("parser helpers share one cursor and own the scanned input", () => {
  using yaml = new YAML();
  const input = new TextEncoder().encode("port: 8080");
  using parser = yaml.parseEvents(input);
  input.fill(0);
  expect(parser[Symbol.iterator]()).toBe(parser);
  expect(parser.next().value?.type).toBe("stream-start");
  expect(
    parser
      .filter((event) => event.type === "scalar")
      .map((event) => event.value)
      .toArray(),
  ).toStrictEqual(["port", "8080"]);
  expect(parser.next().done).toBe(true);
});

test("paused event traversal restores parent tag prefixes and closes empty siblings", () => {
  const yaml = new YAML({ version: "1.0" });
  const events = yaml.parseEvents("!outer/^list [!inner/^list [!^x one], !^x two, {}, []]");
  let first = events.next();
  while (!first.done && first.value.type !== "scalar") first = events.next();
  expect(first.value).toMatchObject({
    tag: "tag:inner.yaml.org,2002:x",
    value: "one",
  });
  yaml.parse("unrelated: value");
  yaml[Symbol.dispose]();
  expect(events.toArray()).toStrictEqual([
    { type: "sequence-end", end: 36 },
    {
      type: "scalar",
      tag: "tag:outer.yaml.org,2002:x",
      value: "two",
      range: [42, 45],
      style: "plain",
    },
    { type: "mapping-start", start: 47, flow: true },
    { type: "mapping-end", end: 49 },
    { type: "sequence-start", start: 51, flow: true },
    { type: "sequence-end", end: 53 },
    { type: "sequence-end", end: 54 },
    { type: "document-end", explicit: false },
    { type: "stream-end" },
  ]);
});

test("breaking or disposing closes only that iterator", () => {
  using yaml = new YAML();
  const a = yaml.parseEvents("a");
  const b = yaml.parseEvents("b");
  for (const event of a) {
    expect(event.type).toBe("stream-start");
    break;
  }
  expect(a.next().done).toBe(true);
  expect(b.next().done).toBe(false);
  b[Symbol.dispose]();
  expect(b.next().done).toBe(true);
  expect(() => yaml.parseDocument(Uint8Array.of(255))).toThrow(YAMLParseError);
});

test("source ranges compose a local edit without re-emitting the YAML stream", () => {
  using yaml = new YAML();
  const source =
    "# 日本語\r\n---\r\nserver: {port: &p !!int 80, copy: *p} # keep\r\n...\r\n---\r\nport: 80\r\n";
  const encode = new TextEncoder();
  const bytes = encode.encode(source);
  const decode = (a: number, b: number) => new TextDecoder().decode(bytes.subarray(a, b));
  const parser = yaml.parseAllDocuments(bytes)[0];
  expect(parser.comments.map(([a, b]) => decode(a, b))).toStrictEqual(["# 日本語", "# keep"]);
  const events = yaml.parseEvents(bytes).toArray();
  const docs = events.filter((e) => e.type === "document-start");
  expect(docs.length).toBe(2);
  expect(docs.map((e) => decode(...e.range)).join("")).toBe(source);
  const scalar = events.find((e) => e.type === "scalar" && e.anchor === "p");
  if (scalar?.type !== "scalar") throw new Error("Expected anchored scalar");
  const [start, end] = scalar.range;
  expect(decode(start, end)).toBe("80");
  expect(decode(0, start) + "8080" + decode(end, bytes.length)).toBe(
    source.replace("!!int 80,", "!!int 8080,"),
  );
  const alias = events.find((e) => e.type === "alias");
  expect(decode(...alias!.range)).toBe("*p");
  const opening = events.find((e) => e.type === "mapping-start" && e.flow);
  const closing = events.find((e) => e.type === "mapping-end");
  if (opening?.type !== "mapping-start" || closing?.type !== "mapping-end")
    throw new Error("Expected mapping boundaries");
  expect(decode(opening.start, closing.end)).toBe("{port: &p !!int 80, copy: *p}");
});

test("comments and directives are available without an editable document", () => {
  using yaml = new YAML();
  const empty = yaml.parseDocument("# only\n");
  expect(empty.comments).toStrictEqual([[0, 6]]);
  expect(
    empty
      .events()
      .map((e) => e.type)
      .toArray(),
  ).toStrictEqual(["stream-start", "stream-end"]);
  const parser = yaml.parseDocument(
    "%YAML 1.2\n%TAG !e! tag:example.org,2026:\n--- !e!item text\n",
  );
  const doc = parser.events().find((e) => e.type === "document-start");
  expect(doc?.explicitVersion).toBe(true);
  expect(doc?.tagDirectives.get("!e!")).toBe("tag:example.org,2026:");
});

test("document prefixes preserve BOMs in source ranges and exclude them from values", () => {
  using yaml = new YAML();
  for (const boundary of ["\n", "\n...\n"]) {
    const first = "\ufeff--- 雪" + boundary;
    const second = "\ufeff# prefix\n--- 猫\n";
    const source = first + second;
    expect(yaml.parseAll(source)).toStrictEqual(["雪", "猫"]);
    const docs = yaml.parseAllDocuments(new TextEncoder().encode(source));
    expect(docs.map((doc) => doc.toString())).toStrictEqual([first, second]);
    expect(docs.map((doc) => doc.get([])?.value)).toStrictEqual(["雪", "猫"]);
  }
  const trailing = "--- a\n...\n\ufeff# trailing prefix\n";
  expect(yaml.parseDocument(trailing).toString()).toBe(trailing);
  expect(yaml.parseAllDocuments(trailing)[0].toString()).toBe(trailing);
  expect(yaml.parseAll("...\n\ufeff--- b")).toStrictEqual(["b"]);
  for (const source of ["a: x\ufeffy", "a: |\n  x\ufeffy", "a: b\n\ufeffc: d"]) {
    expect(() => yaml.parseAll(source)).toThrow(YAMLParseError);
  }
  expect(yaml.parse("['x\ufeffy', \"\ufeff\"]")).toStrictEqual(["x\ufeffy", "\ufeff"]);
});

test("document marker strings and embedded BOMs round-trip as scalar values", () => {
  using yaml = new YAML();
  for (const value of ["...", "... text", "...\ttext", "...abc", "x\ufeffy"]) {
    expect(yaml.parse(stringify(value))).toBe(value);
    expect(yaml.parse(stringify({ [value]: value }))).toStrictEqual({ [value]: value });
  }
});

test("plain scalar indicators and reserved directives follow their grammar", () => {
  using yaml = new YAML();
  for (const source of [
    ",abc",
    "]abc",
    "}abc",
    "a: ,b",
    "- ]x",
    "[| a]",
    "[> a]",
    "%\n---\nx",
    "% # missing name\n--- x",
  ]) {
    expect(() => yaml.parse(source)).toThrow(YAMLParseError);
  }
  expect(yaml.parse("%FUTURE flag\n--- x")).toBe("x");
  expect(yaml.parse("[foo, {a: }, '|', '>']")).toStrictEqual(["foo", { a: null }, "|", ">"]);
  expect(yaml.parse("a: x,y")).toStrictEqual({ a: "x,y" });
});

test("tag shorthands and directive prefixes validate URI characters before expansion", () => {
  using yaml = new YAML();
  for (const source of [
    "!x|y 1",
    "!x<y 1",
    "!x東 1",
    "[!!bad^tag 1]",
    "%TAG !e! !a%\n--- 1",
    "%TAG !e! !a%FF\n--- 1",
    "%TAG !e! !a%ED%A0%80\n--- 1",
    "!x%F4%90%80%80 1",
    "!x%E0%80%80 1",
    "!x%C2x 1",
    "%TAG !e! !a%4\n--- !e!1 1",
    "%TAG !e! !a|\n--- !e!b 1",
    "%TAG !e! ,bad\n--- 1",
    "%TAG !e! tag:example.org,2026:\n--- !e!bad\\tag 1",
  ]) {
    expect(() => yaml.parse(source), source).toThrow(YAMLParseError);
    expect(() => yaml.parseAll(source), source).toThrow(YAMLParseError);
    expect(() => yaml.parseDocument(source), source).toThrow(YAMLParseError);
    expect(() => yaml.parseEvents(source).toArray(), source).toThrow(YAMLParseError);
  }
  for (const [source, tag] of [
    ["!x%7Cy 1", "!x|y"],
    ["!x%E6%9D%B1 1", "!x東"],
    ["!x%F0%9F%90%B6 1", "!x🐶"],
    ["%TAG !e! !a%41\n--- !e!%21 1", "!aA!"],
    ["%TAG !e! tag:example.org,2026:\n--- !e!a%2Cb 1", "tag:example.org,2026:a,b"],
  ]) {
    expect(yaml.parseEvents(source).find((event) => event.type === "scalar")).toHaveProperty(
      "tag",
      tag,
    );
  }
});

test("verbatim tags require a local tag name or a global URI", () => {
  using yaml = new YAML();
  for (const source of ["!<!> foo", "!<$:?> bar", "!<http://x/{a}> foo"]) {
    expect(() => yaml.parse(source)).toThrow(YAMLParseError);
    expect(() => yaml.parseEvents(source).toArray()).toThrow(YAMLParseError);
  }
  for (const tag of ["!bar", "tag:example.org,2026:bar", "https://example.org/tag"]) {
    expect(yaml.parseEvents(`!<${tag}> x`).find((event) => event.type === "scalar")).toHaveProperty(
      "tag",
      tag,
    );
  }
});
