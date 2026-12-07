import { readFileSync } from "node:fs";
import { expect, afterAll, test } from "@rstest/core";
import { stringify, YAML, YAMLParseError } from "wasm-yaml";
import { suiteValue } from "../scripts/suite-values.ts";
import { events } from "../scripts/yaml-events.ts";
import type { SuiteCase } from "../scripts/suite-data.ts";

const cases: SuiteCase[] = JSON.parse(readFileSync(".yaml-test-suite/cases.json", "utf8"));

const yaml = new YAML();
const encoder = new TextEncoder();
for (const fixture of cases) {
  test(fixture.id + " " + fixture.name, () => {
    const bytes = encoder.encode(fixture.source);
    if (fixture.invalid) {
      expect(() => events(bytes)).toThrow(YAMLParseError);
      expect(() => yaml.parse(fixture.source)).toThrow(YAMLParseError);
      expect(() => yaml.parse(bytes)).toThrow(YAMLParseError);
    } else {
      expect(events(bytes)).toBe(fixture.events);
      if (Object.hasOwn(fixture, "expected")) {
        const expected = suiteValue(fixture.id, fixture.expected);
        expect(yaml.parse(fixture.source)).toStrictEqual(expected);
        expect(yaml.parse(bytes)).toStrictEqual(expected);
      }
    }
  });
}

test("stringify round-trips each official single-document value", () => {
  expect(cases.length).toBeGreaterThan(0);
  for (const fixture of cases) {
    if (!Object.hasOwn(fixture, "expected")) continue;
    const options = { mappings: "map" } as const;
    const value = yaml.parse(fixture.source, options);
    expect(yaml.parse(stringify(value), options), fixture.id).toStrictEqual(value);
  }
});

afterAll(() => yaml[Symbol.dispose]());
