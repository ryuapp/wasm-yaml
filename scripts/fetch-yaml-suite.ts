import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import $ from "dax";
import { cases, expectedValue, type SuiteCase } from "./suite-data.ts";

const cache = fileURLToPath(new URL("../.yaml-test-suite/", import.meta.url));
mkdirSync(cache, { recursive: true });
const work = mkdtempSync(join(cache, "run-"));
try {
  const repo = join(work, "upstream");
  await $`git clone --quiet --depth 1 --config core.autocrlf=false -b data-2022-01-17 https://github.com/yaml/yaml-test-suite ${repo}`;
  const fixtures: SuiteCase[] = Array.from(cases(repo), ({ id, directory }) => {
    const read = (file: string) => readFileSync(join(directory, file), "utf8");
    const fixture = { id, name: read("===").trimEnd(), source: read("in.yaml") };
    if (existsSync(join(directory, "error"))) return { ...fixture, invalid: true };
    return { ...fixture, events: read("test.event"), expected: expectedValue(directory)?.value };
  });
  const output = join(work, "cases.json");
  writeFileSync(output, JSON.stringify(fixtures));
  renameSync(output, join(cache, "cases.json"));
} finally {
  rmSync(work, { recursive: true, force: true });
}
