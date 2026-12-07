import { map, record, sequence } from "./parsed-value.ts";
import { expect, test } from "@rstest/core";
import { YAML, YAMLParseError } from "wasm-yaml";

test("nested collections respect the parser depth limit across the public APIs", () => {
  using yaml = new YAML();
  const nested = (depth: number) => {
    let value: Record<string, unknown> = { status: "ready" };
    for (let i = 0; i < depth; i++) value = { child: value };
    return value;
  };
  for (const serialize of [JSON.stringify, (value: unknown) => yaml.stringify(value)]) {
    const ordinary = nested(16);
    const source = serialize(ordinary);
    expect(yaml.parse(source)).toStrictEqual(ordinary);
    expect(
      yaml
        .parseEvents(source)
        .filter((e) => e.type === "mapping-start")
        .toArray().length,
    ).toBe(17);

    const tooDeep = serialize(nested(256));
    const stream = "status: ready\n...\n---\n" + tooDeep;
    expect(() => yaml.parse(tooDeep)).toThrow(YAMLParseError);
    expect(() => yaml.parseAll(stream)).toThrow(YAMLParseError);
    expect(() => yaml.parseEvents(stream)).toThrow(YAMLParseError);
    expect(yaml.parse(source)).toStrictEqual(ordinary);
  }
});

test("a merge copies own properties and preserves the result prototype", () => {
  using yaml = new YAML();
  const source =
    "defaults: &defaults {__proto__: {label: example}, color: blue}\n" +
    "item: {<<: [*defaults, {}, {color: red}], color: green}\n";
  const item = record(record(yaml.parse(source, { merge: true })).item);
  expect(Object.getPrototypeOf(item)).toBe(Object.prototype);
  expect(Object.hasOwn(item, "__proto__")).toBe(true);
  expect(item.__proto__).toStrictEqual({ label: "example" });
  expect(item.label).toBe(undefined);
  expect(item.color).toBe("green");
});

test("empty source mappings count toward the per-document merge budget", () => {
  using yaml = new YAML();
  const source = (length: number) => "{<<: [" + Array(length).fill("{}").join(",") + "]}";
  for (const mappings of ["object", "map"] as const) {
    const options = { merge: true, mappings };
    expect(yaml.parse(source(100_000), options)).toStrictEqual(mappings === "map" ? new Map() : {});
    expect(() => yaml.parse(source(100_001), options)).toThrow(
      expect.objectContaining({
        name: "YAMLParseError",
        message: "YAML merge work limit exceeded",
      }),
    );
  }
  expect(yaml.parse("{active: true}")).toStrictEqual({ active: true });
});

test("a long complex key is bounded in object output and retained in Map output", () => {
  using yaml = new YAML();
  const text = "a".repeat(4_194_304);
  const source = "? [" + text + "]\n: label";
  expect(() => yaml.parse(source)).toThrow(
    expect.objectContaining({
      name: "YAMLParseError",
      message: "YAML mapping key projection limit exceeded",
    }),
  );
  const result = map(yaml.parse(source, { mappings: "map" }));
  expect(result.size).toBe(1);
  const [[key, value]] = result;
  expect(sequence(key)[0]).toBe(text);
  expect(value).toBe("label");
});

test("complex keys still compare by structure and normal aliases preserve identity", () => {
  using yaml = new YAML();
  const data = yaml.parse("label: &label sample\nmapping: {[left, *label]: value}");
  expect(data).toHaveProperty("mapping", { "left,sample": "value" });
  expect(() =>
    yaml.parse("{[left, sample]: first, [left, sample]: second}", { mappings: "map" }),
  ).toThrow(YAMLParseError);
  const shared = record(yaml.parse("items: &items [sample]\nselected: *items"));
  expect(shared.selected).toBe(shared.items);
});

test("nested flow pairs retain their keys and ordered-map tags retain sequence nodes", () => {
  using yaml = new YAML();
  const input = "[[left, right]: pair]";
  const [pair] = sequence(yaml.parse(input, { mappings: "map" }));
  expect([...map(pair)]).toStrictEqual([[["left", "right"], "pair"]]);
  const source = "!!omap [{left: one}, {right: two}]";
  expect(yaml.parseEvents(source).find((e) => e.type === "sequence-start")).toHaveProperty(
    "tag",
    "tag:yaml.org,2002:omap",
  );
  expect(yaml.parse(source, { version: "1.1" })).toStrictEqual(
    new Map([
      ["left", "one"],
      ["right", "two"],
    ]),
  );
});

test("legacy JavaScript type tags remain inert scalar text", () => {
  using yaml = new YAML();
  const source = "value: !!js/function 'text only'";
  expect(yaml.parse(source, { version: "1.1" })).toStrictEqual({ value: "text only" });
  expect(
    yaml
      .parseEvents(source)
      .filter((e) => e.type === "scalar")
      .find((e) => e.tag)?.tag,
  ).toBe("tag:yaml.org,2002:js/function");
});
