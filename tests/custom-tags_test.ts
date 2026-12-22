import { expect, test } from "@rstest/core";
import { parse, parseAll, stringify, YAML, type CustomTag } from "wasm-yaml";
import { sequence } from "./parsed-value.ts";

class Point {
  constructor(
    readonly x: unknown,
    readonly y: unknown,
  ) {}
}

class Path {
  constructor(readonly points: unknown[]) {}
}

const customTags: CustomTag[] = [
  {
    tag: "!Point",
    collection: "map",
    resolve(data, fail) {
      const { x, y } = data instanceof Map ? Object.fromEntries(data) : data;
      if (x === undefined || y === undefined) return fail("Missing coordinates");
      return new Point(x, y);
    },
    identify: (value) => value instanceof Point,
    represent: (point: Point) => ({ x: point.x, y: point.y }),
  },
  {
    tag: "tag:example.org,2026:path",
    collection: "seq",
    resolve: (items) => new Path(items),
    identify: (value) => value instanceof Path,
    represent: (path: Path) => path.points,
  },
  {
    tag: "!url",
    resolve: (text) => new URL(text),
    identify: (value) => value instanceof URL,
    represent: (url: URL) => url.href,
  },
];

test("nested custom tags round-trip with shared references", () => {
  using yaml = new YAML();
  const url = new URL("https://example.org/");
  const point = new Point(1, 2);
  const path = new Path([point, point]);
  const input = [path, point, path, url, url];
  const text = yaml.stringify(input, { customTags });
  expect(text).toContain("!<tag:example.org,2026:path>");
  for (const mappings of ["map", "object"] as const) {
    const result = sequence(yaml.parse(text, { customTags, mappings }));
    expect(result).toStrictEqual(input);
    expect(result[0]).toBe(result[2]);
    expect(result[3]).toBe(result[4]);
    const first = result[0];
    if (!(first instanceof Path)) throw new Error("Expected Path");
    expect(first.points[0]).toBe(result[1]);
    expect(first.points[1]).toBe(result[1]);
  }
});

test("match both the resolved name and the node kind", () => {
  const options = {
    customTags: [
      ...customTags,
      { tag: "!Point", resolve: (value: string) => value.toUpperCase() },
      { tag: "!Point", collection: "seq", resolve: (items) => new Point(items[0], items[1]) },
    ] satisfies CustomTag[],
  };
  expect(parseAll("!Point a\n---\n!Point [1, 2]\n---\n!Point {x: 1, y: 2}", options)).toStrictEqual(
    ["A", new Point(1, 2), new Point(1, 2)],
  );
  expect(parse("!unknown [!Point x]", options)).toStrictEqual(["X"]);
  expect(() => parse("!Point {x: 1}", options)).toThrow(/Missing coordinates/);
  expect(parse("%TAG !e! tag:example.org,2026:\n--- !e!path []", options)).toStrictEqual(
    new Path([]),
  );
});

test("scalar representations are data, and plain strings matching implicit tags stay strings", () => {
  const options = {
    customTags: [
      {
        tag: "!id",
        default: true,
        test: /^ID/g,
        resolve: (text: string) => ({ id: text }),
        identify: (v: unknown) => v !== null && typeof v === "object" && "id" in v,
        represent: (v: { id: string }) => v.id,
      },
    ],
  };
  const values = ["ID", "ID", "x", { id: "a\nkey: injected" }, { id: "123" }];
  expect(parse(stringify(values, options), options)).toStrictEqual(values);
  expect(stringify("hello", { customTags: [{ tag: "!read", resolve: String }] })).toBe("hello\n");
});

test("implicit tags cannot change the type of emitted built-in values", () => {
  const options = {
    customTags: [
      { tag: "!label", default: true, test: /.+/g, resolve: (text: string) => "label:" + text },
    ],
  };
  const input = [42, -1.5, true, false, null, "42", { port: 8080 }];
  expect(parse("42", options)).toBe("label:42");
  expect(parse(stringify(input, options), options)).toStrictEqual(input);
});

test("preserve cyclic collections in place and reject replacing an already referenced root", () => {
  const options = {
    customTags: [
      { tag: "!list", collection: "seq", resolve: (items) => items },
    ] satisfies CustomTag[],
  };
  const result = sequence(parse("&a !list [*a]", options));
  expect(result[0]).toBe(result);
  expect(() => parse("&a !Point {x: *a, y: 2}", { customTags })).toThrow(/self-referencing/);
});

test("represent primitives as tagged collections without anchoring repeated values", () => {
  const origin = Symbol("origin");
  const empty = Symbol("empty");
  const tags: CustomTag[] = [
    {
      tag: "!origin",
      collection: "map",
      identify: (value) => value === origin,
      represent: () =>
        new Map([
          ["x", 0],
          ["y", 0],
        ]),
      resolve: () => origin,
    },
    {
      tag: "!empty",
      collection: "seq",
      identify: (value) => value === empty,
      represent: () => [],
      resolve: () => empty,
    },
  ];
  const input = [origin, empty, origin];
  const text = stringify(input, { customTags: tags });
  expect(text).not.toContain("&");
  expect(parse(text, { customTags: tags })).toStrictEqual(input);
  expect(stringify(1, { customTags: [] })).toBe("1\n");
});

test("validate output definitions and representations", () => {
  for (const tag of [
    { collection: "other" },
    { identify: Boolean },
    { represent: String },
    { identify: Boolean, represent: () => 42 },
    { collection: "seq", identify: Boolean, represent: String },
    { collection: "map", identify: Boolean, represent: () => null },
  ]) {
    const options = { customTags: [{ tag: "!x", resolve: String, ...tag }] };
    // @ts-expect-error Invalid runtime options.
    expect(() => stringify("x", options)).toThrow(TypeError);
  }
  expect(() =>
    stringify(1, {
      customTags: [{ tag: "bad", resolve: String, identify: Boolean, represent: String }],
    }),
  ).toThrow(/tag name/);
});
