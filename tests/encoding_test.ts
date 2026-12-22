import { expect, test, rs } from "@rstest/core";
import { encodeBase64 } from "../src/base64.ts";
import { stringify, YAML, YAMLParseError, YAMLWarning } from "wasm-yaml";

test("byte input preserves scalar boundaries across UTF-8 decoding pages", () => {
  using yaml = new YAML();
  const encode = (text: string) => new TextEncoder().encode(text);
  const page = 1 << 15;
  for (const char of ["x", "é", "松", "🍣"]) {
    for (let n = 0; n <= encode(char).length; n++) {
      const prefix = "a".repeat(page - n);
      const text = prefix + char;
      expect(yaml.parse(encode(text))).toBe(text);
      const long = text + "b".repeat(page * 2) + char;
      const source = long + "\n---\nempty:\nkey: 松🍣\n";
      expect(yaml.parseAll(encode(source))).toStrictEqual([long, { empty: null, key: "松🍣" }]);
      const split = " ".repeat(page - n - 1) + char + ": value";
      expect(yaml.parse(encode(split))).toStrictEqual({ [char]: "value" });
    }
  }
  const malformed = encode("a".repeat(page + 1) + "🍣").subarray(0, -1);
  expect(() => yaml.parse(malformed)).toThrow(expect.objectContaining({ byteOffset: page + 1 }));
});

test("ASCII offsets stay local after a split UTF-8 character and a full page", () => {
  const page = 1 << 15;
  const input =
    "#" + " ".repeat(page - 2) + "🍣\nkey: first\n#" + " ".repeat(page) + "\ntail: last\n";
  using yaml = new YAML();
  expect(yaml.parse(new TextEncoder().encode(input))).toStrictEqual({ key: "first", tail: "last" });
});

test("double quoted escapes combine only adjacent UTF-16 surrogate pairs", () => {
  using yaml = new YAML();
  const source = '{"\\uD83d\\uDe00":"a\\ud800\\udc00\\udbff\\udfffb"}';
  expect(yaml.parse(source)).toStrictEqual(JSON.parse(source));
  expect(yaml.parseDocument(source).get(["😀"])?.value).toBe("a\u{10000}\u{10ffff}b");
  for (const escape of [
    "\\ud800",
    "\\udc00\\ud800",
    "\\ud800\\ud800",
    "\\ud800\\u0000",
    "\\ud800\\udcfz",
    "\\ud800\\\\udc00",
    "\\U0000d800\\udc00",
    "\\ud800\\U0000dc00",
  ]) {
    expect(() => yaml.parse('"' + escape + '"')).toThrow(YAMLParseError);
  }
});

test("binary scalars handle complete groups, both padding lengths and empty input", () => {
  using yaml = new YAML();
  for (const [bytes, expected] of [
    [[], ""],
    [[255], "/w=="],
    [[255, 254], "//4="],
    [[255, 254, 253], "//79"],
  ] as const) {
    const value = new Uint8Array(bytes);
    expect(stringify(value)).toContain(JSON.stringify(expected));
    expect(yaml.parse(`!!binary "${expected}"`)).toStrictEqual(value);
  }
});

test("Base64 delegates to the typed array method when available", () => {
  class NativeBytes extends Uint8Array {}
  const bytes = new NativeBytes([255, 254]);
  const toBase64 = rs.fn(() => "//4=");
  Object.defineProperty(NativeBytes.prototype, "toBase64", { value: toBase64 });
  rs.stubGlobal("Uint8Array", NativeBytes);
  try {
    expect(encodeBase64(bytes)).toBe("//4=");
    expect(toBase64).toHaveBeenCalledOnce();
  } finally {
    rs.unstubAllGlobals();
  }
});

test("Base64 falls back when the native method is unavailable", () => {
  class LegacyBytes extends Uint8Array {}
  Object.defineProperty(LegacyBytes.prototype, "toBase64", { value: undefined });
  rs.stubGlobal("Uint8Array", LegacyBytes);
  try {
    const bytes = new Uint8Array(8193).fill(255);
    const expected = btoa("\xff".repeat(bytes.length));
    expect(encodeBase64(bytes)).toBe(expected);
  } finally {
    rs.unstubAllGlobals();
  }
});

test("invalid UTF-8 reports the first invalid character's byte offset", () => {
  using yaml = new YAML();
  const prefix = new TextEncoder().encode("aé雪🙂");
  for (const suffix of [
    [0x80],
    [0xf5],
    [0xc2],
    [0xe0, 0x80, 0x80],
    [0xed, 0xa0, 0x80],
    [0xf0, 0x80, 0x80, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xc2, 0x20],
  ]) {
    expect(() => yaml.parse(new Uint8Array([...prefix, ...suffix]))).toThrow(
      expect.objectContaining({ byteOffset: prefix.length }),
    );
  }
});

test("diagnostics count Unicode characters and version-specific line breaks", () => {
  for (const ErrorType of [YAMLParseError, YAMLWarning]) {
    expect(new ErrorType().column).toBe(1);
    for (const [input, line, column] of [
      ["a\r\nb", 2, 2],
      ["\u0085\u2028\u2029猫", 4, 2],
      ["€", 1, 2],
    ] as const) {
      const bytes = new TextEncoder().encode(input);
      const err = new ErrorType("message", bytes, bytes.length, "1.1");
      expect([err.byteOffset, err.line, err.column]).toStrictEqual([bytes.length, line, column]);
    }
  }
});

test("source character restrictions apply to values, comments and quoted content", () => {
  using yaml = new YAML();
  for (const code of [0, 7, 11, 12, 31, 127, 128, 132, 134, 159, 0xfffe, 0xffff]) {
    const c = String.fromCharCode(code);
    for (const source of [`猫: a${c}b`, `猫: a # ${c}`, `猫: |\n  a${c}b`, `猫: a${c}\nx: "ok"`]) {
      for (const input of [source, new TextEncoder().encode(source)]) {
        expect(() => yaml.parse(input)).toThrow(YAMLParseError);
        expect(() => yaml.parseEvents(input).toArray()).toThrow(YAMLParseError);
      }
    }
    for (const quote of ["'", '"']) {
      const source = `[ok, ${quote}🐈${c}${c}${quote}, ${quote}${c}${quote}]`;
      if (code < 32) expect(() => yaml.parse(source)).toThrow(YAMLParseError);
      else expect(yaml.parse(source)).toStrictEqual(["ok", `🐈${c}${c}`, c]);
    }
  }
  expect(() => yaml.parseDocument("雪: \ud800")).toThrow(
    expect.objectContaining({ byteOffset: 5 }),
  );
  expect(() => yaml.parse("猫: '\udfff'")).toThrow(YAMLParseError);
  expect(yaml.parse("a\u0085b")).toBe("a\u0085b");
  expect(yaml.parse('"\\0\\a\\x7F"')).toBe("\0\x07\x7f");
});

test("wide Unicode byte streams preserve text and UTF-16 document ranges", () => {
  using yaml = new YAML();
  for (const text of ["a: 🐈", "\ufeffa: 🐈", "a: " + "雪".repeat(4096)]) {
    for (const width of [2, 4]) {
      for (const little of [true, false]) {
        const units =
          width === 2
            ? text.split("").map((c) => c.charCodeAt(0))
            : Array.from(text, (c) => c.codePointAt(0)!);
        const bytes = new Uint8Array(units.length * width);
        const view = new DataView(bytes.buffer);
        units.forEach((unit, i) =>
          width === 2
            ? view.setUint16(i * width, unit, little)
            : view.setUint32(i * width, unit, little),
        );
        expect(yaml.parse(bytes)).toStrictEqual(yaml.parse(text));
        expect(yaml.parseDocument(bytes).get(["a"])?.range).toStrictEqual(
          yaml.parseDocument(text).get(["a"])?.range,
        );
      }
    }
  }
  for (const bytes of [
    [0xfe, 0xff, 0xd8, 0],
    [0xff, 0xfe, 0x20],
    [0, 0, 0, 97, 0],
    [0xff, 0xfe, 0, 0, 0, 0xd8, 0, 0],
    [0, 0, 0xfe, 0xff, 0, 17, 0, 0],
  ])
    expect(() => yaml.parse(new Uint8Array(bytes))).toThrow(YAMLParseError);
});
