import { expect, test } from "@rstest/core";
import { YAML, stringify } from "wasm-yaml";
import { parseOptions, plainType, scanInput, createParserInstance } from "../src/runtime.ts";
import { versionName, legacyType } from "../src/versions.ts";
import { readTagDirectives, resolveTag, resolveLegacyTag } from "../src/tags.ts";

test("numeric spellings are quoted according to the selected schema", () => {
  for (const text of ["0o17", "0xFa", "+123"]) expect(plainType(text, "core")).toBe("int");
  for (const text of ["-.Inf", ".INF", ".NaN", "1.", ".1e2"])
    expect(plainType(text, "core")).toBe("float");
  for (const text of ["0x", "0x@", "0xg", "0o8", "0x1_", "0b11", "+0xA", "1e", ".", "1.2.3"])
    expect(plainType(text, "core")).toBe("str");
  for (const text of ["1.", ".5", "01", "+1", "0x1", "1e+"])
    expect(plainType(text, "json")).toBeUndefined();
  expect(plainType("-0.1e+2", "json")).toBe("float");
  for (const text of ["+0b1_1", "-0xF_f", "07_0", "1_0:2:59", "1:00"])
    expect(legacyType(text)).toBe("int");
  for (const text of ["1:2.3", "0:5.0", "1_0.0_1e-2", ".1_"])
    expect(legacyType(text)).toBe("float");
  for (const text of [
    "08",
    "_1",
    "_",
    "0:1",
    "1:60",
    "1:x",
    "_1:1",
    "1:",
    "0b2",
    "_.__",
    "1:12.1e3",
    "1" + ":59".repeat(10000) + "x",
  ])
    expect(legacyType(text)).toBe("str");
  expect(stringify("a #b")).toContain('"a #b"');
});

test("legacy timestamp fields and zone boundaries", () => {
  const prefix = "2000-02-29";
  for (const time of ["T1:02:03", " 23:59:59.5 Z", "t00:00:00-1", "T00:00:00+23:59"])
    expect(legacyType(prefix + time)).toBe("timestamp");
  for (const time of [
    "x",
    "T24:00:00",
    "T1:60:00",
    "T1:00:60",
    "T1:00:00X",
    "T1:00:00+24",
    "T1:00:00+00:60",
  ])
    expect(legacyType(prefix + time)).toBe("str");
});

test("tag handles, URI schemes and legacy authority dates are validated", () => {
  function fail(message: string): never {
    throw new Error(message);
  }
  for (const invalid of ["!<a|b:c>", "!<a:b|c>"])
    expect(() => resolveTag(invalid, undefined, fail)).toThrow(/verbatim/);
  expect(resolveTag("!<a+b.1:c/d>", undefined, fail)).toBe("a+b.1:c/d");
  for (const handle of ["a!", "!a", "!a_b!"]) {
    expect(() =>
      readTagDirectives(
        1,
        () => 0,
        () => handle,
        (_, message) => fail(message),
      ),
    ).toThrow(/handle/);
  }
  for (const date of ["2000", "2000-01", "2000-01-02"])
    expect(resolveLegacyTag("!example," + date + "/x", undefined, fail).tag).toBe(
      "tag:example," + date + ":x",
    );
  for (const date of ["20", "20ab", "2000_01", "2000-01_02"])
    expect(() => resolveLegacyTag("!example," + date + "/x", undefined, fail)).toThrow(/YAML 1.0/);
});

test("invalid runtime options produce actionable errors", () => {
  using yaml = new YAML();
  for (const [options, message] of [
    [{ schema: "unknown" }, /schema/],
    [{ integers: null }, /integers/],
    [{ mappings: false }, /mappings/],
    [{ mapKey: 5 }, /mapKey/],
    ...[{}, [null], [{ tag: "!x" }], [{ tag: "!x", resolve: String, test: "x" }]].map(
      (customTags) => [{ customTags }, /customTags/] as const,
    ),
  ] as const)
    // @ts-expect-error Exercise runtime validation of invalid options.
    expect(() => yaml.parse("x", options)).toThrow(message);
  // @ts-expect-error Exercise runtime validation of a non-text input.
  expect(() => yaml.parse(5)).toThrow(/string or Uint8Array/);
  expect(() => yaml.parse(new Uint8Array(256 * 1024 * 1024 + 1))).toThrow(/256 MiB/);
  expect(() => yaml.parse("雪".repeat(Math.ceil((256 * 1024 * 1024) / 3)))).toThrow(/256 MiB/);
  expect(yaml.parse("松: 🍣")).toStrictEqual({ 松: "🍣" });
  yaml[Symbol.dispose]();
  expect(() => yaml.parseEvents("")).toThrow(/disposed/);
  expect(() => yaml.parseDocument("")).toThrow(/disposed/);
  expect(() => yaml.parseAllDocuments("")).toThrow(/disposed/);
  expect(parseOptions().version).toBe("1.2");
});

test("parser memory grows in bounded steps and rejects oversized reservations", () => {
  const parser = createParserInstance();
  const page = 65_536;
  expect(parser.memory.buffer.byteLength).toBe(page);
  parser.reserve(page);
  expect(parser.memory.buffer.byteLength).toBe(page);
  parser.reserve(page + 1);
  expect(parser.memory.buffer.byteLength).toBe(2 * page);
  parser.reserve(2 * page + 1);
  expect(parser.memory.buffer.byteLength).toBe(4 * page);
  parser.reserve(300 * page);
  expect(parser.memory.buffer.byteLength).toBe(300 * page);
  parser.reserve(300 * page + 1);
  expect(parser.memory.buffer.byteLength).toBe(556 * page);
  expect(() => parser.reserve(0xffffffff)).toThrow(WebAssembly.RuntimeError);
});

test("non-Wasm errors raised by the scan backend keep their identity", () => {
  const parser = createParserInstance();
  const error = new Error("backend unavailable");
  expect(() =>
    scanInput(
      {
        ...parser,
        parse() {
          throw error;
        },
      },
      "x",
      "1.2",
      0,
      false,
      false,
    ),
  ).toThrow(error);
});

test("plain scalar resolution distinguishes JSON, core and failsafe", () => {
  expect(plainType("true", "failsafe")).toBe("str");
  for (const [value, type] of [
    ["", "null"],
    ["null", "null"],
    ["false", "bool"],
    ["true", "bool"],
    ["12", "int"],
    ["1e3", "float"],
    ["xyz", undefined],
  ] as const)
    expect(plainType(value, "json")).toBe(type);
  for (const value of ["", "~", "null", "Null", "NULL"])
    expect(plainType(value, "core")).toBe("null");
  using yaml = new YAML();
  for (const [text, value] of [
    ["10", 10],
    ["-.inf", -Infinity],
    ["+.inf", Infinity],
    [".inf", Infinity],
    [".Inf", Infinity],
    [".nan", NaN],
  ] as const)
    expect(yaml.parse("!!float " + text)).toBe(value);
  expect(versionName(0)).toBe("1.2");
});

test("legacy resolution handles invalid dates, numeric offsets and special floats", () => {
  using yaml = new YAML({ version: "1.1" });
  for (const invalid of [
    "2024-x",
    "2024-1-05",
    "2024-01-5",
    "2024-00-01",
    "2024-13-01",
    "2024-02-30",
    "2024-01-01T24:00:00",
    "2024-01-01T12:60:00",
    "2024-01-01T12:00:60",
    "2024-01-01T12:00:00+24",
    "2024-01-01T12:00:00+00:60",
  ])
    expect(yaml.parse(invalid)).toBe(invalid);
  expect(yaml.parse("2024-01-01T00:00:00-01:30")).toStrictEqual(
    new Date("2024-01-01T01:30:00.000Z"),
  );
  expect(yaml.parse("2024-01-01T00:00:00+01:30")).toStrictEqual(
    new Date("2023-12-31T22:30:00.000Z"),
  );
  expect(yaml.parse("[.inf, -.inf, .NaN, 0b_, 0x_]")).toStrictEqual([
    Infinity,
    -Infinity,
    NaN,
    0,
    0,
  ]);
  expect(legacyType("word")).toBe("str");
});

test("invalid tag handles and URI escapes are diagnosed", () => {
  using yaml = new YAML();
  expect(() => yaml.parse("%TAG !e! tag:a:\n%TAG !e! tag:b:\n--- !e!x a")).toThrow(/tag handle/);
  const fail = (message: string): never => {
    throw new Error(message);
  };
  for (const token of ["!h!", "!h!a!b", "!bad%XX"])
    expect(() => resolveTag(token, undefined, fail)).toThrow(/Invalid YAML tag/);
  for (const token of ["!", "!<tag:example>"])
    expect(resolveLegacyTag(token, "base", fail).prefix).toBe("base");
  expect(resolveLegacyTag("!example/value", undefined, fail).tag).toBe(
    "tag:example.yaml.org,2002:value",
  );
  for (const token of ["!^x", "!bad:tag", ""])
    expect(() => resolveLegacyTag(token, undefined, fail)).toThrow(/YAML 1.0 tag/);
});

test("built-in tag records respect document handles, schema overrides and host integer types", () => {
  using yaml = new YAML();
  expect(
    yaml.parseAll("%TAG !t! tag:yaml.org,2002:\n--- !t!%69nt '42'\n--- !!bool true", {
      integers: "bigint",
      schema: "failsafe",
    }),
  ).toStrictEqual([42n, true]);
  expect(yaml.parse("[!!int -0, !!float -0, !!float 3]", { integers: "bigint" })).toStrictEqual([
    0n,
    -0,
    3,
  ]);
  expect(yaml.parse("!!merge '<<'")).toBe("<<");
  expect(() => yaml.parse("? [1.5]\n: a\n? [1.50]\n: b", { mappings: "map" })).toThrow(
    /Duplicate YAML mapping key/,
  );
  const legacy = { version: "1.1", integers: "bigint" } as const;
  expect(yaml.parse("[-0b10, 1:02, 0xF_F]", legacy)).toStrictEqual([-2n, 62n, 255n]);
  expect(yaml.parse("date: 2001-12-15\n  2:59:43.1 Z", legacy)).toStrictEqual({
    date: new Date("2001-12-15T02:59:43.100Z"),
  });
  expect(yaml.parse("!s^eq [!^tr yes, !int 07]", { version: "1.0" })).toStrictEqual(["yes", 7]);
  expect(yaml.parse("!%69nt yes", { version: "1.0" })).toBe("yes");
  for (const key of ['"key"', "!custom key", "1.0", "2000-01-01"]) {
    expect(() =>
      yaml.parse(`? [${key}]\n: a\n? [${key}]\n: b`, { ...legacy, mappings: "map" }),
    ).toThrow(/Duplicate YAML mapping key/);
  }
  for (const invalid of ["2001-x", "2001-1-01", "2001-01-1", "2001-02-29"]) {
    expect(legacyType(invalid)).toBe("str");
    expect(yaml.parse(invalid, legacy)).toBe(invalid);
  }
});

test("stringifier enforces scalar, date, object and indentation contracts", () => {
  using yaml = new YAML();
  for (const val of [Symbol("x"), () => 1, new URL("https://example.com"), new Date(NaN)])
    expect(() => stringify(val)).toThrow(TypeError);
  for (const indent of [0, 65, 1.5]) expect(() => stringify("x", { indent })).toThrow(RangeError);
  expect(stringify(undefined)).toBe("null\n");
  expect(stringify({ a: undefined, b: 2 })).toBe("b: 2\n");
  expect(yaml.parse(stringify([Infinity, -Infinity, "\u007f", "\u2029", undefined]))).toStrictEqual(
    [Infinity, -Infinity, "\u007f", "\u2029", null],
  );
  expect(stringify(new Uint8Array([1]), { version: "1.0" })).toMatch(/^--- %YAML:1\.0\n!binary /);
});
