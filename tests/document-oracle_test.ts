import { expect, test } from "@rstest/core";
import { YAML } from "wasm-yaml";

test("deletion preserves the preceding scalar across collection and line boundaries", () => {
  using yaml = new YAML();
  for (const newline of ["\n", "\r\n"]) {
    for (const header of ["|+", ">+", "|2+", ">+2", "|", ">-"]) {
      for (const gap of ["", "\n", "  \n\n", "\n# keep\n"]) {
        for (const [source, path] of [
          ["a: HEADER\n  text\nb: 2\nGAPc: 3\n", ["b"]],
          ["- HEADER\n  text\n- 2\nGAP- 3\n", [1]],
          ["a:\n  nested: HEADER\n    text\nb: 2\nGAPc: 3\n", ["b"]],
        ] as const) {
          const input = source
            .replace("HEADER", header)
            .replace("GAP", gap)
            .replaceAll("\n", newline);
          const doc = yaml.parseDocument(input);
          const before = doc.get([path[0] === 1 ? 0 : "a"])?.value;
          expect(doc.delete(path)).toBe(true);
          const output = doc.toString();
          expect(yaml.parse(output)).toStrictEqual(
            path[0] === 1 ? [before, 3] : { a: before, c: 3 },
          );
          if (gap.includes("#")) expect(output).toContain("# keep");
        }
      }
    }
  }
});

test("block style conversions account for blank lines outside the original token", () => {
  using yaml = new YAML();
  for (const style of ["literal", "folded"] as const) {
    for (const value of ["\n", "\n\n", "a\n\n", "a\nb\n\n\n"]) {
      for (const gap of ["\n", "\r\n\r\n", "  \n", "\n# keep\n"]) {
        const doc = yaml.parseDocument(
          "x: " + JSON.stringify(value) + " # inline\n" + gap + "b: 1\n",
        );
        doc.get("x")!.style = style;
        expect(doc.get("x")!.style).toBe(style);
        const output = doc.toString();
        expect(output).toContain("# inline");
        if (gap.includes("#")) expect(output).toContain("# keep");
        expect(yaml.parse(output)).toStrictEqual({ x: value, b: 1 });
      }
    }
  }
  const tail = yaml.parseDocument('x: "a\\n\\n"\n  ');
  tail.get("x")!.style = "literal";
  expect(tail.get(["x"])?.value).toBe("a\n\n");
});

test("ordered maps use keys for reading, editing, insertion and deletion", () => {
  using yaml = new YAML();
  for (const source of [
    "!!omap [1: a, 0: b]",
    "!!omap\n- 1: a\n- 0: b\n",
    "&x !!omap [{1: a}, {0: b}]",
  ]) {
    const doc = yaml.parseDocument(source);
    const expected = new Map<string | number, unknown>([
      [1, "a"],
      [0, "b"],
    ]);
    const verify = () => expect(yaml.parse(doc.toString())).toStrictEqual(expected);
    expect(doc.get(0)!.value).toBe("b");
    doc.get(0)!.value = "changed";
    expected.set(0, "changed");
    verify();
    doc.set(["nested", "port"], 80);
    expected.set("nested", { port: 80 });
    verify();
    doc.delete(["nested", "port"]);
    expected.set("nested", {});
    verify();
    for (const key of [0, "nested", 1]) {
      doc.delete(key);
      expected.delete(key);
      verify();
    }
  }
  const bare = yaml.parseDocument("!!omap [name, .nan: old]");
  expect(bare.get("name")!.value).toBeNull();
  expect(bare.get("name")!.style).toBeUndefined();
  expect(bare.get(["name"])?.range).toStrictEqual([12, 12, 12]);
  bare.set("name", "demo").set(NaN, "new");
  expect(bare.get([])?.value).toStrictEqual(
    new Map<string | number, string>([
      ["name", "demo"],
      [NaN, "new"],
    ]),
  );
  for (const anchor of ["{name: old}", "name"]) {
    const alias = yaml.parseDocument("base: &base " + anchor + "\nlist: !!omap [*base]\n");
    alias.set(["list", "name"], "new");
    expect(alias.get(["list", "name"])?.value).toBe("new");
    expect(alias.toString()).toContain("base: &base " + anchor);
  }
});

test("legacy merge directives never shadow an editable literal key", () => {
  using yaml = new YAML({ version: "1.1" });
  for (const merge of ["<<", "!!merge <<", "&m <<"]) {
    for (const literal of ['"<<"', "'<<'", "!!str <<"]) {
      const base = merge + ": {a: 1}\n";
      const doc = yaml.parseDocument(base + literal + ": old\n");
      doc.get("<<")!.lineComment = " key";
      doc.set("<<", "new");
      expect(doc.toString()).toBe(base + literal + ": new # key\n");
      expect(doc.get([])?.value).toStrictEqual({ a: 1, "<<": "new" });
      expect(doc.delete("<<")).toBe(true);
      expect(doc.toString()).toBe(base);
      expect(doc.get("<<")).toBeUndefined();
      doc.set("<<", "added");
      expect(doc.get([])?.value).toStrictEqual({ a: 1, "<<": "added" });
    }
  }
});

test("replacing anchored settings preserves the anchor line, comments and alias value", () => {
  using yaml = new YAML();
  for (const eol of ["\n", "\r\n"]) {
    for (const body of ["  port: 80", "  - old", "- old"]) {
      const header = ["defaults: &既定 # shared settings", "  # production"].join(eol) + eol;
      const tail = eol + "server: *既定 # keep" + eol;
      const doc = yaml.parseDocument(header + body + tail);
      doc.set("defaults", { port: 443 });
      const edited = doc.toString();
      expect(edited).toBe(header + "  {port: 443}" + tail);
      expect(yaml.parse(edited)).toStrictEqual({ defaults: { port: 443 }, server: { port: 443 } });
    }
  }
});

test("a block sequence item keeps headComment above its dash and lineComment on the dash line", () => {
  using yaml = new YAML();
  const source = "- name: api\n  port: 80\n";
  for (const beforeFirst of [true, false]) {
    const doc = yaml.parseDocument(source);
    const item = doc.get(0)!;
    if (beforeFirst) item.headComment = " before";
    item.lineComment = " inline";
    if (!beforeFirst) item.headComment = " before";
    expect(doc.toString()).toBe("# before\n- # inline\n  name: api\n  port: 80\n");
  }
});

test("commenting a compact collection keeps its children aligned and preserves their values", () => {
  using yaml = new YAML();
  for (const eol of ["\n", "\r\n"]) {
    for (const gap of [" ", "   "]) {
      for (const indent of ["", "  "]) {
        const prefix = indent ? "items:" + eol : "";
        const path = indent ? ["items", 0] : [0];
        const column = indent + " " + gap;
        for (const [first, second, child] of [
          ["名前: one", "port: 80", { 名前: "one", port: 80 }],
          ["- one", "- 80", ["one", 80]],
        ] as const) {
          const rest = second + eol + indent + "- next" + eol;
          const src = prefix + indent + "-" + gap + first + eol + column + rest;
          const doc = yaml.parseDocument(src);
          const values = [child, "next"];
          for (const comment of [" memo", " updated", null]) {
            doc.get(path)!.lineComment = comment;
            const edited = doc.toString();
            expect(doc.get(path)!.lineComment).toBe(comment ?? undefined);
            expect(yaml.parse(edited)).toStrictEqual(indent ? { items: values } : values);
            expect(edited).toContain(column + first + eol + column + rest);
          }
        }
      }
    }
  }
});

test("appending after an empty collection, blank scalar line, or trailing comment keeps the previous entry", () => {
  using yaml = new YAML();
  for (const [source, previous] of [
    ["item: []", []],
    ["item: |+\n  a\n  ", "a\n\n"],
    ["item: |\n  a\n# trailing", "a\n"],
  ] as const) {
    const doc = yaml.parseDocument(source);
    doc.set("added", 42);
    expect(yaml.parse(doc.toString())).toStrictEqual({ item: previous, added: 42 });
  }
});

test("block scalar values depend on the header indicators, including after a sibling is appended", () => {
  using yaml = new YAML();
  for (const style of ["|", ">"]) {
    for (const indicator of ["", "-", "+", "2-", "+2", "2+"]) {
      for (const note of ["", " # high-priority", " # C++"]) {
        for (const eol of ["\n", "\r\n"]) {
          for (const ending of ["", eol, eol + eol]) {
            const source =
              "list:" + eol + "  - " + style + indicator + note + eol + "    日本語" + ending;
            const breaks = indicator.includes("-")
              ? 0
              : indicator.includes("+")
                ? ending.length / eol.length
                : Number(Boolean(ending));
            const expected = "日本語" + "\n".repeat(breaks);
            expect(yaml.parse(source)).toStrictEqual({ list: [expected] });
            for (const appendToList of [true, false]) {
              const doc = yaml.parseDocument(source);
              if (appendToList) doc.set(["list", 1], 42);
              else doc.set("added", 42);
              const edited = doc.toString();
              expect(yaml.parse(edited)).toStrictEqual(
                appendToList ? { list: [expected, 42] } : { list: [expected], added: 42 },
              );
              expect(edited).toContain(note + eol + "    日本語");
            }
          }
        }
      }
    }
  }
});

type Style = "plain" | "single" | "double" | "literal" | "folded";
interface Entry {
  value: string;
  style: Style;
  before: string | null;
  lineComment: string | null;
}

// Independent renderer for a small YAML grammar: one editable string and
// an untouched neighbor. Byte equality also checks comment placement and EOLs.
function render(entry: Entry, eol: string) {
  let token: string;
  switch (entry.style) {
    case "plain":
      token = entry.value;
      break;
    case "single":
      token = "'" + entry.value + "'";
      break;
    case "double":
      token = JSON.stringify(entry.value);
      break;
    case "literal":
      token = "|2-";
      break;
    case "folded":
      token = ">2-";
      break;
  }
  const lines = [];
  if (entry.before !== null) lines.push("#" + entry.before);
  lines.push("name: " + token + (entry.lineComment === null ? "" : " #" + entry.lineComment));
  if (entry.style === "literal" || entry.style === "folded") lines.push("  " + entry.value);
  lines.push("keep: 0x50 # untouched", "");
  return lines.join(eol);
}

const operations = [
  "value",
  "single",
  "double",
  "literal",
  "folded",
  "before",
  "comment",
  "removeComment",
] as const;

test("document edits match the source model across operation pairs and flush boundaries", () => {
  using yaml = new YAML();
  for (const eol of ["\n", "\r\n"]) {
    for (const first of operations) {
      for (const second of operations) {
        for (const flushBetween of [false, true]) {
          const model: Entry = { value: "demo", style: "plain", before: null, lineComment: " old" };
          const doc = yaml.parseDocument(render(model, eol));
          const node = doc.get("name")!;
          for (const [index, op] of [first, second].entries()) {
            switch (op) {
              case "value":
                node.value = model.value = "東京";
                if (model.style === "literal" || model.style === "folded") model.style = "plain";
                break;
              case "before":
                node.headComment = model.before = " 設定";
                break;
              case "comment":
                node.lineComment = model.lineComment = " 本番";
                break;
              case "removeComment":
                node.lineComment = model.lineComment = null;
                break;
              default:
                node.style = model.style = op;
            }
            if (index === 1 || flushBetween) {
              expect(
                doc.toString(),
                JSON.stringify({ eol, first, second, index, flushBetween }),
              ).toBe(render(model, eol));
            }
          }
        }
      }
    }
  }
});

const collectionActions = ["update", "append", "removeFirst", "removeLast"] as const;

test("removal preserves separated comments and compact collection parents", () => {
  using yaml = new YAML();
  const flow = yaml.parseDocument(
    "bucket: [one, # keep\n  # detached\n\n  # before two\n  two  # inline two\n  ]\n",
  );
  flow.delete(["bucket", 1]);
  expect(flow.toString()).toBe("bucket: [one, # keep\n  # detached\n\n  ]\n");

  const compact = yaml.parseDocument("- name: demo # remove\n- keep\n");
  compact.delete([0, "name"]);
  expect(compact.toString()).toBe("- {}\n- keep\n");
});

test("map and sequence edits keep comments attached to the surviving entries", () => {
  using yaml = new YAML();
  for (const mapping of [true, false]) {
    for (const flow of [true, false]) {
      for (const eol of ["\n", "\r\n"]) {
        const rows = ["bucket:" + (flow ? (mapping ? " {" : " [") : "")];
        for (const key of ["a", "b"]) {
          rows.push("  # before " + key);
          const prefix = mapping ? key + ": " : flow ? "" : "- ";
          rows.push("  " + prefix + key + (flow ? "," : "") + " # inline " + key);
        }
        if (flow) rows.push(mapping ? "  }" : "  ]");
        rows.push("keep: 0x50 # untouched", "");
        const source = rows.join(eol);
        for (const first of collectionActions) {
          for (const second of collectionActions) {
            const doc = yaml.parseDocument(source);
            const bucket = doc.get("bucket")!;
            const entries = ["a", "b"].map((key) => ({ key, value: key }));
            for (const [step, action] of [first, second].entries()) {
              const label = JSON.stringify({ mapping, flow, eol, first, second, step });
              if (action === "append") {
                const key = "new" + step;
                bucket.set(mapping ? key : entries.length, "東京");
                entries.push({ key, value: "東京" });
              } else {
                const index = action === "removeLast" ? entries.length - 1 : 0;
                const entry = entries[index];
                const path = mapping ? entry.key : index;
                if (action === "update") {
                  bucket.set(path, "変更");
                  entry.value = "変更";
                } else {
                  bucket.delete(path);
                  entries.splice(index, 1);
                }
              }
              const output = doc.toString();
              const expected = mapping
                ? Object.fromEntries(entries.map((e) => [e.key, e.value]))
                : entries.map((e) => e.value);
              expect(yaml.parse(output), label).toStrictEqual({ bucket: expected, keep: 80 });
              expect(output.endsWith("keep: 0x50 # untouched" + eol), label).toBe(true);
              for (const key of ["a", "b"]) {
                const index = entries.findIndex((e) => e.key === key);
                expect(output.includes("# before " + key), label).toBe(index >= 0);
                expect(output.includes("# inline " + key), label).toBe(index >= 0);
                if (index >= 0) {
                  const node = bucket.get(mapping ? key : index)!;
                  expect(node.headComment, label).toBe(" before " + key);
                  expect(node.lineComment, label).toBe(" inline " + key);
                }
              }
            }
          }
        }
      }
    }
  }
});
