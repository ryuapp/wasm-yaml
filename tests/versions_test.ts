import { record } from "./parsed-value.ts";
import { execFile } from "node:child_process";
import { expect, test } from "@rstest/core";
import { promisify } from "node:util";
import { YAML, YAMLParseError, stringify } from "wasm-yaml";

test("serialized numbers recover their JS values across versions and schemas", () => {
  using yaml = new YAML();
  const numbers = [-0, 0, Number.MIN_VALUE, Number.MAX_VALUE, Infinity, -Infinity, NaN];
  for (const exponent of [-100, -7, -6, 0, 20, 21, 100]) {
    for (const mantissa of [-1.5, -1, 1, 1.5]) {
      numbers.push(Number(`${mantissa}e${exponent}`));
    }
  }
  for (const version of ["1.0", "1.1", "1.2", "1.3-draft"] as const) {
    for (const schema of [undefined, "core", "json", "failsafe"] as const) {
      const source = stringify(numbers, { version, schema });
      expect(yaml.parse(source, { version, schema })).toStrictEqual(numbers);
    }
  }
});

test("YAML 1.2 is the default and the 1.3 draft is available by option", () => {
  using yaml = new YAML();
  using legacy = new YAML({ version: "1.1" });
  using draft = new YAML({ version: "1.3-draft" });
  expect(draft.parse("off")).toBe("off");
  const input = "[off, 010, 0o10, 1:20, 2024-02-29]";
  const modern = ["off", 10, 8, "1:20", "2024-02-29"];
  expect(yaml.parse(input)).toStrictEqual(modern);
  expect(yaml.parse(input, { version: "1.2" })).toStrictEqual(modern);
  expect(legacy.parse(input)).toStrictEqual([false, 8, "0o10", 80, new Date("2024-02-29")]);
  expect(legacy.parse(input, { version: "1.3-draft" })).toStrictEqual(modern);
  expect(legacy.parse(input, { schema: "core" })).toStrictEqual(modern);
  expect(legacy.parse("# empty")).toBe(null);
  // @ts-expect-error Exercise runtime validation of an unsupported version.
  expect(() => yaml.parse("yes", { version: "1.3" })).toThrow(TypeError);
  // @ts-expect-error Exercise runtime validation of an unsupported version.
  expect(() => yaml.parse("yes", { version: "1.4" })).toThrow(TypeError);
});

test("version directives preserve the configured parsing version", () => {
  using yaml = new YAML();
  const input = "%YAML 1.1\n--- yes\n...\n--- yes\n...\n%YAML 1.2\n--- yes\n";
  expect(yaml.parseAll(input)).toStrictEqual(["yes", "yes", "yes"]);
  expect(yaml.parseAll(input, { version: "1.1" })).toStrictEqual([true, true, true]);
  const docs = yaml
    .parseEvents(input)
    .filter((e) => e.type === "document-start")
    .toArray();
  expect(docs.map((doc) => [doc.version, doc.explicitVersion])).toStrictEqual([
    ["1.1", true],
    ["1.2", false],
    ["1.2", true],
  ]);
  expect(yaml.parse("%YAML 1.3\n--- off", { version: "1.0" })).toBe(false);
  expect(
    yaml.parseEvents("%YAML 1.3\n--- off").find((e) => e.type === "document-start")?.version,
  ).toBe("1.3-draft");
  expect(() => yaml.parse("%YAML 1.3-draft\n--- off")).toThrow(YAMLParseError);
  expect(() => yaml.parse("%YAML 2.0\n--- false")).toThrow(YAMLParseError);
  expect(() => yaml.parse("%YAML 1.1\n%YAML 1.2\n--- false")).toThrow(YAMLParseError);
});

test("unknown 1.x minor versions retain fallback metadata and the configured schema", () => {
  using yaml = new YAML({ version: "1.1" });
  for (const minor of ["4", "10", "4294967297", "9".repeat(80)]) {
    const source = `%YAML 1.${minor}\n--- yes\n`;
    expect(yaml.parse(source)).toBe(true);
    expect(yaml.parseAll(source + "...\n--- yes\n")).toStrictEqual([true, true]);
    expect(yaml.parseEvents(source).find((event) => event.type === "document-start")).toMatchObject(
      {
        version: "1.2",
        explicitVersion: true,
      },
    );
  }
  for (const invalid of ["1.", "1.x", "1.-4", "1.4x", "1.4.0", "2.4"]) {
    expect(() => yaml.parse(`%YAML ${invalid}\n--- yes`)).toThrow(YAMLParseError);
  }
});

test("legacy scalars support exact integers, timestamps, and merge keys", () => {
  using yaml = new YAML({ version: "1.1" });
  expect(yaml.parse("[0b11, 1:20, 9007199254740993]", { integers: "bigint" })).toStrictEqual([
    3n,
    80n,
    9007199254740993n,
  ]);
  expect(yaml.parse("[-0, -1:20.5, 2024-02-29T01:30:00+02:00]")).toStrictEqual([
    -0,
    -80.5,
    new Date("2024-02-28T23:30:00Z"),
  ]);
  expect(() => yaml.parse("{014: a, 12: b}")).toThrow(/Duplicate YAML mapping key/);
  const mapping = "base: &defaults {flag: yes}\nitem: {<<: *defaults}";
  expect(yaml.parse(mapping)).toStrictEqual({ base: { flag: true }, item: { flag: true } });
  expect(yaml.parse(mapping, { merge: false })).toStrictEqual({
    base: { flag: true },
    item: { "<<": { flag: true } },
  });
});

test("sexagesimal integers round once and preserve exact bigint values across group boundaries", () => {
  using yaml = new YAML({ version: "1.1" });
  for (const n of [7, 8, 21, 173, 174, 4096]) {
    const source = "1" + ":59".repeat(n);
    const exact = 2n * 60n ** BigInt(n) - 1n;
    expect(yaml.parse(source)).toBe(Number(exact));
    expect(yaml.parse("-" + source, { integers: "bigint" })).toBe(-exact);
  }
  const leading = "1" + "0".repeat(309);
  expect(yaml.parse(leading + ":01")).toBe(Infinity);
  expect(yaml.parse(leading + ":01", { integers: "bigint" })).toBe(BigInt(leading) * 60n + 1n);
  expect(yaml.parse("!!int -1" + ":0".repeat(64_000))).toBe(-Infinity);
});

test("YAML 1.0 headers and shorthand tags are exposed by the event and value APIs", () => {
  using yaml = new YAML({ version: "1.0" });
  const input =
    "--- %YAML:1.0\nquoted: !str yes\ncount: !int 010\n" +
    "root: !example.org,2002/^root\n  child: !^child value\n";
  const events = yaml.parseEvents(input).toArray();
  expect(events.find((e) => e.type === "document-start")?.version).toBe("1.0");
  expect(events.filter((e) => e.type === "scalar").find((e) => e.value === "value")).toHaveProperty(
    "tag",
    "tag:example.org,2002:child",
  );
  const expected = { quoted: "yes", count: 8, root: { child: "value" } };
  expect(yaml.parse(input)).toStrictEqual(expected);
});

test("legacy line separators are interpreted according to the selected version", () => {
  using yaml = new YAML();
  const input = 'quote: "one\u2028  two"\u0085block: |\u0085  first\u2029  second\u0085';
  const value = { quote: "one\u2028two", block: "first\u2029second\n" };
  expect(yaml.parse(input, { version: "1.1" })).toStrictEqual(value);
  expect(yaml.parse("'one\n  two\n\n  three'", { version: "1.1" })).toBe("one two\nthree");
  expect(yaml.parse('"one\u0085two"')).toBe("one\u0085two");
  for (const br of ["\u0085", "\u2028", "\u2029"]) {
    const source = ["---", "", "key: 1", "block: |-", "  a", "  b", "..."].join(br);
    expect(yaml.parse(source, { version: "1.1" })).toStrictEqual({
      key: 1,
      block: br === "\u0085" ? "a\nb" : "a" + br + "b",
    });
    const quoted = '"a' + br + br + '  b"';
    expect(yaml.parse(quoted, { version: "1.1" })).toBe(
      br === "\u0085" ? "a\nb" : "a" + br + br + "b",
    );
    expect(yaml.parse(quoted)).toBe("a" + br + br + "  b");
  }
});

test("stringification preserves values when reading back a declared version", () => {
  using yaml = new YAML();
  using legacy = new YAML({ version: "1.1" });
  const value = ["yes", new Date(0), 1e21];
  expect(legacy.parse(stringify(value, { version: "1.1" }))).toStrictEqual(value);
  const source = stringify(["yes", 1e21], { version: "1.2" });
  expect(source).toMatch(/^%YAML 1\.2\n---\n/);
  expect(yaml.parse(source)).toStrictEqual(["yes", 1e21]);
  const draftSource = stringify(["yes", 1e21], { version: "1.3-draft" });
  expect(draftSource).toMatch(/^%YAML 1\.3\n---\n/);
  expect(yaml.parse(draftSource)).toStrictEqual(["yes", 1e21]);
});

test("legacy binary, set, ordered map, and pairs retain their types", () => {
  using yaml = new YAML();
  const source =
    "binary: &data !!binary |\n  SGVs\n  bG8=\ncopy: *data\n" +
    "members: !!set {key: null, 2: null}\nordered: !!omap [{first: 1}, {2: two}]\n" +
    "pairs: !!pairs [{first: 1}, {first: 2}]\n";
  const expected = {
    binary: new TextEncoder().encode("Hello"),
    copy: new TextEncoder().encode("Hello"),
    members: new Set(["key", 2]),
    ordered: new Map<string | number, string | number>([
      ["first", 1],
      [2, "two"],
    ]),
    pairs: [{ first: 1 }, { first: 2 }],
  };
  const options = { version: "1.1" } as const;
  const direct = record(yaml.parse(source, options));
  expect(direct).toStrictEqual(expected);
  expect(direct.binary).toBe(direct.copy);
  expect(
    yaml.parse(stringify({ binary: expected.binary, members: expected.members }, options)),
  ).toStrictEqual({ binary: expected.binary, members: expected.members });
  expect(yaml.parse(source)).toStrictEqual(expected);
  const generated = record(
    yaml.parse(stringify({ first: expected.binary, second: expected.binary, date: new Date(0) })),
  );
  expect(generated.first).toBe(generated.second);
  expect(generated.date).toStrictEqual(new Date(0));

  expect(yaml.parse("--- %YAML:1.0\n!set {key: null}", { version: "1.0" })).toStrictEqual(
    new Set(["key"]),
  );
  for (const bad of [
    "!!binary 'not base64'",
    "!!set [key]",
    "!!set {key: true}",
    "!!omap [{first: 1}, {first: 2}]",
    "!!pairs [{first: 1, second: 2}]",
  ]) {
    expect(() => yaml.parse(bad, options)).toThrow(YAMLParseError);
  }
  expect(() => yaml.parse("data: &data !!binary SGVsbG8=\nvalue: {<<: *data}", options)).toThrow(
    /Merge sources must be YAML mappings/,
  );
});

test("binary tags round trip when Node built-ins are unavailable", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "-e",
    `
    globalThis.process = undefined;
    globalThis.Buffer = undefined;
    const { YAML, stringify } = await import("wasm-yaml");
    using yaml = new YAML();
    const result = yaml.parse(new TextEncoder().encode("data: &data !!binary SGVsbG8=\\ncopy: *data"));
    const typed = result.data.constructor === Uint8Array;
    const shared = result.data === result.copy;
    const original = new TextDecoder().decode(result.data);
    result.data[0] = 0x4a;
    const updated = new TextDecoder().decode(yaml.parse(stringify(result)).data);
    const bytes = Uint8Array.from({ length: 20_005 }, (_, index) => index & 255);
    const view = bytes.subarray(2, -1);
    const decoded = yaml.parse(stringify(view));
    const matches = decoded instanceof Uint8Array && decoded.length === view.length &&
      decoded.every((byte, index) => byte === view[index]);
    console.log(JSON.stringify({ typed, shared, original, updated, matches, empty: yaml.parse("!!binary ''").length }));
  `,
  ]);
  expect(JSON.parse(stdout)).toStrictEqual({
    typed: true,
    shared: true,
    original: "Hello",
    updated: "Jello",
    matches: true,
    empty: 0,
  });
});
