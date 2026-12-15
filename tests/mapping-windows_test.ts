import { execFileSync } from "node:child_process";
import { expect, test } from "@rstest/core";
import { YAML, YAMLParseError } from "wasm-yaml";

import { record } from "./parsed-value.ts";

const encoder = new TextEncoder();
const gap = "#" + " ".repeat(4 * 1024 ** 2) + "\n";
function mapping(first: string, last: string, header = "") {
  return encoder.encode(header + first + "\n" + gap + "middle: ok\n" + gap + last + "\n");
}

test("tag handles and anchors remain in scope across root mapping entries", () => {
  using yaml = new YAML();
  const header = "%YAML 1.1\n%TAG !s! tag:yaml.org,2002:\n%TAG !a! tag:app,2026:\n---\n";
  const input = mapping(
    "first: &a !s!int 010\nmap: &m {x: 1}",
    "last: !s!str 80\nflag: yes\ncopy: *m\ntag: !a!name abc",
    header,
  );
  const result = record(yaml.parse(input));
  expect(result).toStrictEqual(yaml.parse(new TextDecoder().decode(input)));
  expect(result).toMatchObject({ first: 10, last: "80", flag: "yes" });
  expect(result.copy).toBe(result.map);
  expect(
    yaml.parse(mapping("n: 1", "tail: !!int unknown", "%TAG !! tag:app,2026:\n---\n")),
  ).toMatchObject({ tail: "unknown" });
  expect(() => yaml.parse(mapping("a: 1", "tail: !s!str 4"))).toThrow(/Undeclared/);
});

test("cross-window alias consumers share reference identity, counts and key semantics", () => {
  using yaml = new YAML();
  const first = "a: &a {p: 1}\nb: &b 0x50\nc: &c [*c]\nd: &d [*b, *b]";
  for (const [tail, options] of [
    ["x: *a\ny: *c\nz: *d", {}],
    ["*b : *a", { stringKeys: true }],
    ["x: !!pairs [*a,*b]\ny: !!omap [*a,*b]", {}],
    ["x: !!pairs [*a,*b]\ny: !!omap [*a,*b]", { mappings: "map" }],
    ["x: {<<: *a}", { merge: true }],
    ["? [*b]\n: v\nx: &again [*b]\ny: *again", {}],
  ] as const) {
    const src = mapping(first, tail);
    expect(yaml.parse(src, options)).toStrictEqual(
      yaml.parse(new TextDecoder().decode(src), options),
    );
  }
  for (const [first, tail, options] of [
    ["a: &x 1", "b: *x", { maxAliasCount: 0 }],
    ["a: &x []", "*x : b", { stringKeys: true }],
    ["a: &x !!omap [{p: 1}]", "b: {<<: *x}", { merge: true }],
    ["a: &x {p: 1,q: 2}", "b: !!pairs [*x]", {}],
    ["a: &x [1]", "b: !!pairs [*x]", {}],
    ["a: &x a", "b: !!omap [*x, *x]", {}],
    ["a: 1", "b: *unknown", {}],
    ["a: 1", "a: 2", {}],
    ["1: x", '"1": y', {}],
    ["a: 1", "a: 2", { mapKey: String }],
    ["a: 1", "alone", {}],
  ] as const)
    expect(() => yaml.parse(mapping(first, tail), options)).toThrow(YAMLParseError);
});

test("incomplete windows retry without changing syntax, offsets or values", () => {
  using yaml = new YAML();
  const width = 4 * 1024 ** 2;
  // Split a four-byte character inside the initial lookahead.
  const comment = "#" + " ".repeat(2 * width - 2) + "🍣\n";
  expect(yaml.parse(encoder.encode(comment))).toBe(null);
  expect(yaml.parse(encoder.encode("a: [" + " ".repeat(2 * width) + "3]"))).toStrictEqual({
    a: [3],
  });
  expect(() => yaml.parse(encoder.encode("a: &later *missing\n" + comment))).toThrow(
    YAMLParseError,
  );
  const source = encoder.encode("a: 1\n" + gap + "b: 2\n" + gap + "last: !missing!foo x\n");
  try {
    yaml.parse(source, { version: "1.2" });
    throw Error("expected invalid YAML");
  } catch (error) {
    expect(error).toBeInstanceOf(YAMLParseError);
    if (error instanceof YAMLParseError) expect(error.line).toBe(5);
  }
  const before = "a: 1\n" + "#" + " ".repeat(width) + "\n";
  for (const fragment of ["alone", "{a: 2}"]) {
    expect(() => yaml.parse(encoder.encode(before + fragment + "\n" + gap))).toThrow(
      /block mapping entry/,
    );
  }
  const pairs = mapping("a: &x ~\nb: &y 0x50", "tail: !!pairs [*x,*y]");
  for (const options of [{}, { stringKeys: true }]) {
    expect(yaml.parse(pairs, options)).toStrictEqual(
      yaml.parse(new TextDecoder().decode(pairs), options),
    );
  }
  expect(() =>
    yaml.parse(mapping("base: &a {<<: {}}", "tail: !!pairs [*a]"), { merge: true }),
  ).toThrow(/one key/);
});

test("custom tag callbacks can reuse the parser while later entries retain the original input", () => {
  using yaml = new YAML();
  const bytes = mapping(
    "first: !app!value x",
    "last: !s!str 80",
    "%TAG !app! tag:app,2026:\n%TAG !s! tag:yaml.org,2002:\n---\n",
  );
  const customTags = [
    {
      tag: "tag:app,2026:value",
      resolve() {
        bytes.fill(0);
        expect(yaml.parse("nested")).toBe("nested");
        yaml[Symbol.dispose]();
        return "resolved";
      },
    },
  ];
  expect(yaml.parse(bytes, { customTags })).toMatchObject({ first: "resolved", last: "80" });
  using other = new YAML();
  expect(() =>
    other.parse(mapping("first: &a !none x", "tail: *a"), {
      customTags: [{ tag: "!none", resolve: () => undefined }],
    }),
  ).toThrow(/alias cannot resolve/);
});

test("workers preserve retained anchor readers across several prefetched windows", () => {
  using yaml = new YAML();
  for (const header of ["", "%TAG !s! tag:yaml.org,2002:\n---\n"]) {
    const data = encoder.encode(
      header +
        ["a: 0", "b: &saved {k: 1}", "c: 2", "d: 3", "e: 4", "f: *saved", "g: 6"].join("\n" + gap),
    );
    const value = record(yaml.parse(data));
    expect(value.f).toBe(value.b);
    expect(value.g).toBe(6);
  }
});

test("a resolver can parse another large mapping on the same instance", () => {
  using yaml = new YAML();
  const inner = mapping("base: &ref {v: 2}", "copy: *ref");
  const outer = mapping("nested: !parse document", "tail: end");
  const value = record(
    yaml.parse(outer, { customTags: [{ tag: "!parse", resolve: () => yaml.parse(inner) }] }),
  );
  const nested = record(value.nested);
  expect(nested.base).toBe(nested.copy);
  expect(value.tail).toBe("end");
});

test("default resolution parses a large mapping without shared memory or a worker", () => {
  const code = `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "#platform") return next(specifier, { ...context, conditions: ["import"] });
        return next(specifier, context);
      }
    });
    const { YAML } = await import("wasm-yaml");
    assert.ok(import.meta.resolve("#platform").endsWith("/source.js"));
    globalThis.Worker = globalThis.Atomics = globalThis.SharedArrayBuffer = undefined;
    const gap = "#" + " ".repeat(4 * 1024 ** 2) + "\\n";
    const bytes = new TextEncoder().encode("a: &first {x: 1}\\n" + gap + "b: 2\\n" + gap + "c: *first\\n");
    using yaml = new YAML();
    const result = yaml.parse(bytes);
    assert.equal(result.a, result.c);
    assert.equal(result.b, 2);
  `;
  expect(() => execFileSync(process.execPath, ["--input-type=module", "-e", code])).not.toThrow();
});
