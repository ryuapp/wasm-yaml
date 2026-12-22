import { expect, test } from "@rstest/core";
import { parseDocument } from "wasm-yaml";

test("node properties distinguish tag delimiters from verbatim URI punctuation", () => {
  const doc = parseDocument("x: 1\n");
  const node = doc.get("x")!;
  expect(() => {
    node.anchor = "";
  }).toThrow(/anchor/);
  for (const tag of ["!bad name", "!a,b", "!<a<,b>", "!<a>,b>"])
    expect(() => {
      node.tag = tag;
    }).toThrow(/tag/);
  node.tag = "!<tag:yaml.org,2002:str>";
  expect(doc.toString()).toContain("!<tag:yaml.org,2002:str>");
});

test("single quotes preserve tabs and switch to escapes for noncharacters", () => {
  const doc = parseDocument("x: 'old'\n");
  doc.set("x", "a\tb");
  expect(doc.toString()).toBe("x: 'a\tb'\n");
  doc.set("x", "a\ufffe");
  expect(doc.toString()).toBe('x: "a\\ufffe"\n');
});

test("moving a block scalar across EOF preserves the final newline of its value", () => {
  for (const source of [
    "- |\n  a\n- b",
    "- a\n- |\n  b",
    "- a\n- |\n  b\n",
    "- |\n  a\n- b\n- c",
  ]) {
    const seq = parseDocument(source).get([])!;
    const expected = seq.content.map((n) => n.value).toReversed();
    seq.splice(0, expected.length, ...seq.content.toReversed());
    expect(seq.value).toStrictEqual(expected);
  }
  const seq = parseDocument("- 1\n# foot\n\n- 2\n").get([])!;
  seq.splice(0, 2, ...seq.content.toReversed());
  expect(seq.get(1)!.footComment).toBe(" foot");
  seq.splice(0, 2, ...seq.content.toReversed());
  expect(seq.get(0)!.footComment).toBe(" foot");
});

test("sequence moves preserve spelling, comments and outside references", () => {
  const doc = parseDocument(
    "items:\r\n  # number\r\n  - &n 0x10 # one\r\n  - 'two' # two\r\nref: *n\r\n",
  );
  const items = doc.get("items")!;
  items.splice(0, 2, ...items.content.toReversed());
  expect(doc.toString()).toBe(
    "items:\r\n  - 'two' # two\r\n  # number\r\n  - &n 0x10 # one\r\nref: *n\r\n",
  );
  expect(doc.get("ref")!.value).toBe(16);
  const [two] = items.splice(0, 1);
  items.splice(1, 0, 42, two);
  expect(items.value).toStrictEqual([16, 42, "two"]);
  expect(items.get(2)!.lineComment).toBe(" two");
  const invalid = parseDocument("[&v 1, *v]");
  const refs = invalid.get([])!;
  expect(() => refs.splice(0, 2, ...refs.content.toReversed())).toThrow();
  expect(invalid.toString()).toBe("[&v 1, *v]");
});

test("flow moves keep comments with their nodes", () => {
  for (const source of ["[a, # note\n b]", "[a # note\n , b]"]) {
    const seq = parseDocument(source).get([])!;
    seq.splice(0, 2, ...seq.content.toReversed());
    expect(seq.get(1)!.lineComment).toBe(" note");
    seq.splice(0, 2, ...seq.content.toReversed());
    expect(seq.get(0)!.lineComment).toBe(" note");
  }
  const seq = parseDocument("[\n # head\n a, b]").get([])!;
  seq.splice(0, 2, ...seq.content.toReversed());
  expect(seq.get(1)!.headComment).toBe(" head");
  const tail = parseDocument("[a, b, # end\n c]").get([])!;
  tail.splice(0, 2, tail.content[1], tail.content[0]);
  expect(tail.value).toStrictEqual(["b", "a", "c"]);
});

test("splice counts mapping pairs and accepts existing pairs in source order", () => {
  const doc = parseDocument("name: 'demo' # project\n# final\nend: true\n");
  const root = doc.get([])!;
  root.splice(1, 0, "version", "1.0.0");
  expect(doc.toString()).toBe("name: 'demo' # project\nversion: 1.0.0\n# final\nend: true\n");
  const entries = root.content;
  root.splice(0, 3, ...entries.slice(4), ...entries.slice(0, 4));
  expect(doc.toString()).toBe("# final\nend: true\nname: 'demo' # project\nversion: 1.0.0\n");
  const pair = root.splice(1, 1);
  expect(pair.map((n) => n.value)).toStrictEqual(["name", "demo"]);
  root.splice(0, 0, ...pair);
  expect(doc.toString()).toBe("name: 'demo' # project\n# final\nend: true\nversion: 1.0.0\n");
  expect(() => root.splice(0, 0, "name", "dup")).toThrow(RangeError);
  expect(() => root.splice(0, 0, "test", root.content[1])).toThrow(TypeError);
  expect(() => root.splice(0, 1, root.content[0], root.content[3])).toThrow(TypeError);
  const flow = parseDocument("{name: x, end: 1}").get([])!;
  flow.splice(1, 0, "active", true);
  expect(Object.keys(Object(flow.value))).toStrictEqual(["name", "active", "end"]);
  flow.splice(0, 1, "name", "y");
  expect(flow.get("name")!.value).toBe("y");
  const complex = parseDocument("? [1, 2]\n: true\n").get([])!;
  complex.splice(1, 0, "hello", 2);
  expect(complex.get("hello")!.value).toBe(2);
});

test("source moves require compatible collection layouts", () => {
  const doc = parseDocument("a: [1]\nb:\n  - 2\n");
  const b = doc.get("b")!;
  expect(() => b.splice(1, 0, doc.get("a")!.get(0))).toThrow(TypeError);
  const seq = parseDocument("- 3").get([])!;
  expect(() => b.splice(1, 0, seq.get(0))).toThrow(RangeError);
});

test("renaming keys updates lookups, rejects collisions and escapes line breaks", () => {
  const doc = parseDocument("a: 1\nb: 2\n");
  const key = doc.get([])!.content[0];
  expect(() => {
    key.value = "b";
  }).toThrow(RangeError);
  key.value = "c";
  expect(doc.has("a")).toBe(false);
  expect(doc.get("c")?.value).toBe(1);
  key.value = "a\nb";
  expect(doc.get("a\nb")?.value).toBe(1);
  key.value = true;
  expect(key.value).toBe(true);
});

test("properties on block collections use their own entry indicator", () => {
  for (const source of ["x:\n- 1\n", "x: # note\n  a: 1\n", "-\n  - 1\n", "a: 1\nb: 2\n", "x:"]) {
    const doc = parseDocument(source);
    const node = doc.get("x") ?? doc.get(0) ?? doc.get([])!;
    node.anchor = "new";
    expect(node.anchor).toBe("new");
    node.anchor = null;
    expect(doc.toString()).toBe(source);
  }
  const nested = parseDocument("- a: 1\n").get(0)!;
  nested.anchor = "new";
  expect(nested.value).toStrictEqual({ a: 1 });
  const doc = parseDocument("x: &empty\n");
  doc.get("x")!.anchor = null;
  expect(doc.toString()).toBe("x:\n");
  const tab = parseDocument("x:\t&empty\n");
  tab.get("x")!.anchor = null;
  expect(tab.toString()).toBe("x:\t\n");
});

test("content exposes live key and value slots in source order", () => {
  const doc = parseDocument("server:\n  host: localhost # keep\n  ports: [80, 8080]\n");
  const server = doc.get("server")!;
  const children = server.content;
  expect(Object.isFrozen(children)).toBe(true);
  expect(children.map((n) => n.value)).toStrictEqual(["host", "localhost", "ports", [80, 8080]]);
  const [key, host, , ports] = children;
  expect(key.content).toStrictEqual([]);
  key.value = "hostname";
  key.style = "double";
  host.value = "prod";
  expect(doc.toString()).toBe('server:\n  "hostname": prod # keep\n  ports: [80, 8080]\n');
  expect(server.get("hostname")!.value).toBe("prod");
  expect(key.value).toBe("hostname");
  expect(ports.get(0)?.value).toBe(80);
  ports.set(1, 90);
  expect(ports.content[1].value).toBe(90);
  expect(ports.delete(1)).toBe(true);
  expect(ports.has(1)).toBe(false);
  const child = ports.content[0];
  ports.value = "closed";
  expect(() => child.value).toThrow(RangeError);
});

test("content works on non-string keys, aliases and nested sequences", () => {
  const root = parseDocument("? [a, b]\n: &one 1\ntrue: *one\n").get([])!;
  const [key, value, boolean, alias] = root.content;
  expect(key.content.map((n) => n.value)).toStrictEqual(["a", "b"]);
  expect(value.anchor).toBe("one");
  expect(boolean.value).toBe(true);
  expect(alias.alias).toBe("one");
  expect(alias.value).toBe(1);
  expect(alias.content).toStrictEqual([]);
});

test("renaming an anchor changes only aliases bound to that definition", () => {
  const doc = parseDocument("a: &x !!str 1\nb: *x # *x\nc: &x 2\nd: *x\n");
  const a = doc.get("a")!;
  a.anchor = "元";
  expect(doc.toString()).toBe("a: &元 !!str 1\nb: *元 # *x\nc: &x 2\nd: *x\n");
  expect(a.tag).toBe("!!str");
  expect(a.alias).toBeUndefined();
  expect(() => {
    a.anchor = null;
  }).toThrow(RangeError);
  expect(() => {
    a.anchor = "x";
  }).toThrow(RangeError);
  expect(() => {
    a.anchor = "bad name";
  }).toThrow(RangeError);
  const d = doc.get("d")!;
  d.alias = "元";
  expect(d.value).toBe("1");
  expect(() => {
    d.alias = "missing";
  }).toThrow();
  expect(d.alias).toBe("元");
  expect(() => {
    d.tag = "!!int";
  }).toThrow(TypeError);
  expect(() => {
    a.alias = "x";
  }).toThrow(TypeError);
});

test("adding and removing explicit properties preserves neighboring tokens", () => {
  const doc = parseDocument("a: 123 # number\nb: null\n");
  const a = doc.get("a")!;
  a.tag = "!!str";
  a.anchor = "a";
  a.anchor = "a";
  expect(a.value).toBe("123");
  a.tag = "!!int";
  expect(a.value).toBe(123);
  expect(() => {
    a.tag = "str";
  }).toThrow(RangeError);
  const b = doc.get("b")!;
  b.alias = "a";
  expect(b.value).toBe(123);
  expect(doc.toString()).toBe("a: &a !!int 123 # number\nb: *a\n");
  b.value = null;
  a.anchor = undefined;
  a.tag = null;
  expect(doc.toString()).toBe("a: 123 # number\nb: null\n");
  expect(a.tag).toBeUndefined();
});

test("properties on block collections, empty values and mapping keys", () => {
  const doc = parseDocument("a:\n  - 1\nb: # note\nc:\n");
  doc.get("a")!.anchor = "items";
  expect(doc.get("a")!.value).toStrictEqual([1]);
  doc.get("b")!.anchor = "empty";
  doc.get("c")!.anchor = "last";
  expect(doc.get("b")!.lineComment).toBe(" note");
  expect(doc.get("c")!.anchor).toBe("last");
  doc.get([])!.content[2].alias = "items";
  expect(doc.get([])!.content[2].alias).toBe("items");
});

test("splice uses array bounds and returns nodes backed by the old snapshot", () => {
  const doc = parseDocument("ports: [80, 8080]\n");
  const ports = doc.get("ports")!;
  expect(ports.splice(-1, 0, 443)).toStrictEqual([]);
  expect(doc.toString()).toBe("ports: [80, 443, 8080]\n");
  expect(ports.splice(1, -1)).toStrictEqual([]);
  const removed = ports.splice(-10, 2, 22);
  expect(ports.value).toStrictEqual([22, 8080]);
  expect(removed.map((n) => n.value)).toStrictEqual([80, 443]);
  removed[0].value = 9;
  expect(ports.value).toStrictEqual([22, 8080]);
  ports.splice(1);
  ports.splice(Infinity, undefined, 23);
  expect(doc.toString()).toBe("ports: [22, 23]\n");
  expect(() => ports.get(0)!.splice(0)).toThrow(TypeError);
  expect(() => doc.get([])!.splice(0, 0, "missing value")).toThrow(TypeError);
});

test("block splice preserves indentation, comments, references and scalar endings", () => {
  const doc = parseDocument("x:\r\n  - 1\r\n  # last\r\n  - 3 # end\r\n");
  const x = doc.get("x")!;
  x.splice(1, 0, 2);
  x.splice(0, 0, 0);
  expect(doc.toString()).toBe("x:\r\n  - 0\r\n  - 1\r\n  - 2\r\n  # last\r\n  - 3 # end\r\n");
  const last = x.splice(-1)[0];
  expect(last.headComment).toBe(" last");
  expect(last.lineComment).toBe(" end");
  x.splice(0);
  expect(x.value).toStrictEqual([]);
  x.splice(0, 0, { a: 1 }, [2]);
  expect(x.value).toStrictEqual([{ a: 1 }, [2]]);
  const seq = parseDocument("- |\n  test").get([])!;
  seq.splice(1, 0, "new");
  expect(seq.value).toStrictEqual(["test", "new"]);
  seq.splice(0, 1, "a", "b");
  expect(seq.value).toStrictEqual(["a", "b", "new"]);
  const refs = parseDocument("x: [&v 1, 2]\ny: *v").get("x")!;
  expect(() => refs.splice(0, 2)).toThrow(RangeError);
});
