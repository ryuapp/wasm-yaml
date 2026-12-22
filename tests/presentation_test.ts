import { YAMLDocument } from "../src/parser.ts";
import { expect, test } from "@rstest/core";
import { YAML } from "wasm-yaml";

test("node handles edit the owning document and retain source formatting", () => {
  using yaml = new YAML();
  const source =
    "\ufeff# document\r\n\r\nserver:\r\n  # first\r\n  # second\r\n  port: 0x50  # dev\r\n# after\r\n";
  const doc = yaml.parseDocument(source);
  const path = ["server", "port"];
  const port = doc.get(path)!;
  path.pop();
  expect(port.value).toBe(80);
  expect(port.lineComment).toBe(" dev");
  expect(port.headComment).toBe(" first\n second");
  port.headComment = " 本番\n 設定";
  port.lineComment = "prod";
  expect(doc.toString()).toBe(
    source.replace("first", "本番").replace("second", "設定").replace("# dev", "#prod"),
  );
  port.headComment = undefined;
  port.lineComment = null;
  port.value = 90;
  expect(port.lineComment).toBeUndefined();
  expect(port.headComment).toBeUndefined();
  expect(doc.toString()).toBe("\ufeff# document\r\n\r\nserver:\r\n  port: 90\r\n# after\r\n");
  expect(doc.get("missing")).toBeUndefined();
  expect(yaml.parseDocument("").get([])).toBeUndefined();
  doc.get("server")!.value = 1;
  expect(() => port.value).toThrow(/no longer exists/);
});

test("comments on sequences, flow entries, nested collections and empty values", () => {
  using yaml = new YAML();
  for (const [source, path, want] of [
    ["- one\n- two\n", [1], "- one\n- two # test\n"],
    ["a: # old\nb: 2", ["a"], "a: # test\nb: 2"],
    ["a:\n  - x\n", ["a"], "a: # test\n  - x\n"],
    ["a: &a # old\n  x: y\n", ["a"], "a: &a # test\n  x: y\n"],
    ["-\n- b\n", [0], "- # test\n- b\n"],
    ["{a: x, # old\n b: z}", ["a"], "{a: x, # test\n b: z}"],
    ["--- hi", [], "--- hi # test"],
    ["a: |2- # old\n  value\n", ["a"], "a: |2- # test\n  value\n"],
  ] as const) {
    const doc = yaml.parseDocument(source);
    const node = doc.get(path)!;
    node.lineComment = " test";
    expect(node.lineComment).toBe(" test");
    expect(doc.toString()).toBe(want);
  }
  const list = yaml.parseDocument("list:\n  [a, b]\n");
  list.get(["list", 0])!.lineComment = " first";
  expect(list.get("list")!.value).toStrictEqual(["a", "b"]);
  const flow = yaml.parseDocument("{a: x, b: y}");
  const a = flow.get("a")!;
  a.lineComment = " inline";
  a.headComment = " before";
  expect(flow.get([])!.value).toStrictEqual({ a: "x", b: "y" });
  const root = yaml.parseDocument("x").get([])!;
  root.headComment = "";
  expect(root.headComment).toBe("");
  root.headComment = null;
  expect(() => {
    root.lineComment = "a\nb";
  }).toThrow();
  const mapping = yaml.parseDocument("a: x").get([])!;
  expect(mapping.lineComment).toBeUndefined();
  expect(mapping.style).toBe("block");
  expect(() => {
    mapping.lineComment = "x";
  }).toThrow();
  using legacy = new YAML({ version: "1.1" });
  const legacyRoot = legacy.parseDocument("foo").get([])!;
  legacyRoot.headComment = "a\u2028b";
  legacyRoot.lineComment = "ok";
  expect(legacyRoot.headComment).toBe("a\nb");
});

test("string replacements retain quotes, comments and anchors", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("host: &base 'dev' # host\ncopy: *base\nlabel: \"test\"\n");
  doc.set("host", "it's prod");
  const label = doc.get("label")!;
  label.value = 'say "hi"';
  expect(label.style).toBe("double");
  expect(doc.toString()).toBe(
    `host: &base 'it''s prod' # host\ncopy: *base\nlabel: "say \\"hi\\""\n`,
  );
  expect(doc.get("copy")!.value).toBe("it's prod");
  const flow = yaml.parseDocument(`['one', "two"]`);
  flow.set(0, "").set(1, 42);
  expect(flow.toString()).toBe("['', 42]");
});

test("replacements use the most recent style before flushing", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("'old'");
  const root = doc.get([])!;
  root.value = "first";
  expect(root.style).toBe("single");
  root.value = "second";
  expect(root.style).toBe("single");
  root.style = "double";
  root.value = "third";
  expect(doc.toString()).toBe('"third"');
  root.value = 42;
  root.value = "new";
  expect(doc.toString()).toBe("new");
});

test("single quotes retain line breaks when folding is lossless", () => {
  using yaml = new YAML();
  for (const source of ["'old'", "key: 'old'\r\n"]) {
    const path = source.startsWith("key") ? ["key"] : [];
    for (const value of ["a\nb", "a\n\nb", "a\n b", "a \nb", "a\0b"]) {
      const doc = yaml.parseDocument(source);
      doc.set(path, value);
      expect(doc.get(path)!.style).toBe(/[ \0]/.test(value) ? "double" : "single");
      expect(yaml.parseDocument(doc.toString()).get(path)?.value).toBe(value);
    }
  }
});

test("collection styles compose with pending scalar edits and preserve sibling bytes", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument(
    "server:\r\n  host: localhost\r\n  ports:\r\n    - 80\r\n    - 443\r\nother: 'keep'\r\n",
  );
  const server = doc.get("server")!;
  const ports = server.get("ports")!;
  server.get("host")!.style = "double";
  ports.style = "flow";
  expect(ports.style).toBe("flow");
  ports.style = "flow";
  expect(doc.toString()).toBe(
    "server:\r\n  host: \"localhost\"\r\n  ports: [80, 443]\r\nother: 'keep'\r\n",
  );
  ports.style = "block";
  expect(doc.toString()).toContain("ports:\r\n    - 80\r\n    - 443\r\n");
  server.style = "flow";
  expect(doc.toString()).toBe(
    "server: {host: \"localhost\", ports: [80, 443]}\r\nother: 'keep'\r\n",
  );
  expect(ports.style).toBe("flow");
  expect(() => {
    ports.style = "block";
  }).toThrow(RangeError);
  server.style = "block";
  expect(server.style).toBe("block");
  expect(ports.style).toBe("flow");
  expect(doc.toString()).toContain('server:\r\n  host: "localhost"\r\n  ports: [80, 443]');
});

test("collection styles retain anchors, aliases, tags, comments and scalar spellings", () => {
  using yaml = new YAML();
  for (const source of [
    "a: &base\n  - &port 0x50 # http\n  - *port # same\ncopy: *base\n",
    "a: # header\n  - '東京'\n  # before\n  - !!str 123\n",
    "a: [1, # one\n  2 # two\n  ] # ports\n",
    "a: {x: 2, y: [1, 2]}",
    "a:\n  - x: 1\n    y: [abc]\n  - hi\n",
    "a:\n- hello, world\n- !!str\n-\n",
    "a:\n  b: | # block\n    hi\n    bye\n  c: 2\n",
    "a:\n  - x\n  - &x # c\n    b: hello\n",
    "a:\n  - &key name\n  - *key : 'value'\n",
    "a: [\n  # first\n  hello,\n  world\n  ]\n",
    "a:\n  - x\n  - |\n    hi\nnext: 42",
    "a:\n  - [1,\n    2]\n",
  ]) {
    const doc = yaml.parseDocument(source);
    const node = doc.get("a")!;
    const initial = node.style!;
    for (const style of [initial === "flow" ? "block" : "flow", initial] as const) {
      node.style = style;
      const output = doc.toString();
      expect(node.style).toBe(style);
      expect(yaml.parse(output), output).toStrictEqual(yaml.parse(source));
      for (const token of source.match(/#[^\n]*|[&*]\w+|!!str|0x50|'[^']*'/g) ?? [])
        expect(output).toContain(token);
    }
  }
});

test("root collection styles and incompatible styles", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("[1, 2]");
  const root = doc.get([])!;
  root.style = "block";
  expect(doc.toString()).toBe("- 1\n- 2");
  root.style = "flow";
  expect(doc.toString()).toBe("[1, 2]");
  const commented = yaml.parseDocument("[x, y # item\n ] # list\n");
  commented.get([])!.style = "block";
  expect(commented.toString()).toBe("# list\n- x\n- y # item\n");
  const nested = yaml.parseDocument("{a: [1,2], b: [3,4]}");
  nested.get([])!.style = "block";
  expect(nested.toString()).toBe("a: [1,2]\nb: [3,4]");
  expect(() => {
    yaml.parseDocument('- "\\ud800\n  x"\n').get([])!.style = "flow";
  }).toThrow(/Invalid YAML escape/);
  expect(() => {
    root.style = "single";
  }).toThrow(TypeError);
  expect(() => {
    root.get(0)!.style = "flow";
  }).toThrow(TypeError);
  expect(() => {
    yaml.parseDocument("{}").get([])!.style = "block";
  }).toThrow(RangeError);
  expect(doc.toString()).toBe("[1, 2]");
});

test("node style edits preserve values, comments and anchors", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("name: &name 'demo'  # old\ncopy: *name\n");
  const name = doc.get("name")!;
  expect(name.style).toBe("single");
  name.style = "literal";
  name.lineComment = " new";
  name.headComment = " before";
  expect(doc.toString()).toBe("# before\nname: &name |2-  # new\n  demo\ncopy: *name\n");
  expect(doc.get("copy")!.value).toBe("demo");
  name.style = "plain";
  name.style = "plain";
  expect(doc.toString()).toBe("# before\nname: &name demo  # new\ncopy: *name\n");
  for (const value of [
    "one\ntwo",
    "one\n\ntwo\n",
    "\n",
    "x\n\n",
    "a\n indented\nb",
    "it's fine",
    "",
  ]) {
    const node = yaml.parseDocument(JSON.stringify(value)).get([])!;
    for (const style of ["folded", "literal", "double"] as const) {
      node.style = style;
      expect(node.value).toBe(value);
    }
  }
  yaml.parseDocument('"one\\ntwo"').get([])!.style = "single";
  yaml.parseDocument("|-\n  hello").get([])!.style = "single";
  expect(() => {
    yaml.parseDocument('"true"').get([])!.style = "plain";
  }).toThrow();
  expect(() => {
    yaml.parseDocument("2").get([])!.style = "single";
  }).toThrow();
  expect(() => {
    doc.get("copy")!.style = "single";
  }).toThrow();
  expect(() => {
    yaml.parseDocument("[x]").get(0)!.style = "folded";
  }).toThrow();
  expect(() => {
    // @ts-expect-error JavaScript callers may supply an invalid style.
    name.style = "other";
  }).toThrow();
});

test("scalar writes share a scan and pending values are visible across handles", () => {
  let scans = 0;
  const doc = new YAMLDocument("server:\n  port: 80\n  host: localhost\n", "1.2", () => {
    scans++;
    return null;
  });
  const port = doc.get(["server", "port"])!;
  port.value = 8080;
  port.lineComment = " prod";
  port.value = 9000;
  const host = doc.get(["server", "host"])!;
  host.value = "example.org";
  expect(doc.get(["server", "port"])!.value).toBe(9000);
  expect(port.lineComment).toBe(" prod");
  expect(scans).toBe(1);
  expect(doc.get("server")!.value).toEqual({ port: 9000, host: "example.org" });
  expect(doc.toString()).toBe("server:\n  port: 9000 # prod\n  host: example.org\n");
  expect(scans).toBe(2);

  host.value = null;
  port.value = false;
  expect(doc.get(["server", "port"])?.range).toEqual([16, 21, 29]);
  expect(scans).toBe(3);
  doc.get("server")!.value = { enabled: true };
  expect(doc.get(["server", "enabled"])!.value).toBe(true);
  expect(scans).toBe(4);
  doc.get(["server", "enabled"])!.lineComment = " invalid\0";
  expect(() => doc.toString()).toThrow();
  expect(doc.get(["server", "enabled"])?.value).toBe(true);
});

test("inline scalar styles share the pending value and source ranges", () => {
  let scans = 0;
  const doc = new YAMLDocument("old", "1.2", () => {
    scans++;
    return null;
  });
  const root = doc.get([])!;
  root.value = "new";
  root.style = "single";
  root.headComment = " before";
  expect(root.style).toBe("single");
  expect(root.value).toBe("new");
  expect(scans).toBe(1);
  expect(doc.toString()).toBe("# before\n'new'");
  root.style = "double";
  root.style = "plain";
  root.style = "plain";
  root.lineComment = undefined;
  expect(doc.toString()).toBe("# before\nnew");
  root.value = "true";
  expect(root.style).toBe("double");
  expect(scans).toBe(3);
});
test("document nodes expose kind and one-based Unicode source positions after edits", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("🌲: &a [one, two]\r\ncopy: *a\r\n");
  expect(doc.get([])?.kind).toBe("mapping");
  const seq = doc.get("🌲")!;
  expect([seq.kind, seq.line, seq.column]).toStrictEqual(["sequence", 1, 4]);
  expect(seq.get(0)?.kind).toBe("scalar");
  const alias = doc.get("copy")!;
  expect([alias.kind, alias.line, alias.column]).toStrictEqual(["alias", 2, 7]);
  alias.headComment = " note";
  expect(alias.line).toBe(3);
});

test("trailing comments stay distinct from the next entry's leading comments", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("a: 1 # line\r\n# next\r\nb: 2");
  const a = doc.get("a")!;
  const b = doc.get("b")!;
  expect(a.footComment).toBeUndefined();
  a.footComment = " foot\n more";
  expect(doc.toString()).toBe("a: 1 # line\r\n# foot\r\n# more\r\n\r\n# next\r\nb: 2");
  expect(a.footComment).toBe(" foot\n more");
  expect(b.headComment).toBe(" next");
  a.footComment = null;
  expect(a.footComment).toBeUndefined();
  b.footComment = " last";
  expect(b.footComment).toBe(" last");
  const root = yaml.parseDocument("[1]\n").get([])!;
  root.footComment = " end";
  expect(root.footComment).toBe(" end");
  expect(root.get(0)?.footComment).toBeUndefined();
  expect(() => {
    root.get(0)!.footComment = " invalid";
  }).toThrow(RangeError);
});

test("foot comments preserve block scalar values and legacy line breaks", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("a: |\n  text");
  const node = doc.get("a")!;
  node.footComment = " foot";
  expect(node.value).toBe("text");
  expect(node.footComment).toBe(" foot");
  using legacy = new YAML({ version: "1.1" });
  const seq = legacy.parseDocument("- 1\n- 2\n");
  seq.get(0)!.footComment = " first\u0085 second";
  expect(seq.toString()).toBe("- 1\n# first\n# second\n\n- 2\n");
});
