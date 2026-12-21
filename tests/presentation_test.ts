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
  expect(port.comment).toBe(" dev");
  expect(port.commentBefore).toBe(" first\n second");
  port.commentBefore = " 本番\n 設定";
  port.comment = "prod";
  expect(doc.toString()).toBe(
    source.replace("first", "本番").replace("second", "設定").replace("# dev", "#prod"),
  );
  port.commentBefore = undefined;
  port.comment = null;
  port.value = 90;
  expect(port.comment).toBeUndefined();
  expect(port.commentBefore).toBeUndefined();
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
    node.comment = " test";
    expect(node.comment).toBe(" test");
    expect(doc.toString()).toBe(want);
  }
  const list = yaml.parseDocument("list:\n  [a, b]\n");
  list.get(["list", 0])!.comment = " first";
  expect(list.get("list")!.value).toStrictEqual(["a", "b"]);
  const flow = yaml.parseDocument("{a: x, b: y}");
  const a = flow.get("a")!;
  a.comment = " inline";
  a.commentBefore = " before";
  expect(flow.get([])!.value).toStrictEqual({ a: "x", b: "y" });
  const root = yaml.parseDocument("x").get([])!;
  root.commentBefore = "";
  expect(root.commentBefore).toBe("");
  root.commentBefore = null;
  expect(() => {
    root.comment = "a\nb";
  }).toThrow();
  const mapping = yaml.parseDocument("a: x").get([])!;
  expect(mapping.comment).toBeUndefined();
  expect(mapping.style).toBeUndefined();
  expect(() => {
    mapping.comment = "x";
  }).toThrow();
  using legacy = new YAML({ version: "1.1" });
  const legacyRoot = legacy.parseDocument("foo").get([])!;
  legacyRoot.commentBefore = "a\u2028b";
  legacyRoot.comment = "ok";
  expect(legacyRoot.commentBefore).toBe("a\nb");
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
      expect(yaml.parseDocument(doc.toString()).getValue(path)).toBe(value);
    }
  }
});

test("node style edits preserve values, comments and anchors", () => {
  using yaml = new YAML();
  const doc = yaml.parseDocument("name: &name 'demo'  # old\ncopy: *name\n");
  const name = doc.get("name")!;
  expect(name.style).toBe("single");
  name.style = "literal";
  name.comment = " new";
  name.commentBefore = " before";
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
  port.comment = " prod";
  port.value = 9000;
  const host = doc.get(["server", "host"])!;
  host.value = "example.org";
  expect(doc.get(["server", "port"])!.value).toBe(9000);
  expect(port.comment).toBe(" prod");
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
  doc.get(["server", "enabled"])!.comment = " invalid\0";
  expect(() => doc.toString()).toThrow();
  expect(doc.getValue(["server", "enabled"])).toBe(true);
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
  root.commentBefore = " before";
  expect(root.style).toBe("single");
  expect(root.value).toBe("new");
  expect(scans).toBe(1);
  expect(doc.toString()).toBe("# before\n'new'");
  root.style = "double";
  root.style = "plain";
  root.style = "plain";
  root.comment = undefined;
  expect(doc.toString()).toBe("# before\nnew");
  root.value = "true";
  expect(root.style).toBe("double");
  expect(scans).toBe(3);
});
