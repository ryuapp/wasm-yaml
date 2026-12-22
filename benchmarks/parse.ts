import { deepStrictEqual } from "node:assert";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { YAML as BunYAML } from "bun";
import { load } from "js-yaml";
import { bench, do_not_optimize, group, run } from "mitata";
import { parse as parseWasm } from "wasm-yaml";
import { parse } from "yaml";

const githubRevision = "b92256ce46b5b43d8b43e016c9a8158167a23b0a";

async function readGitHubOpenAPI() {
  const path = join(import.meta.dir, "../.cache", `github-${githubRevision}.yaml`);
  const cached = Bun.file(path);
  if (await cached.exists()) return cached.text();

  const response = await fetch(
    `https://raw.githubusercontent.com/github/rest-api-description/${githubRevision}/descriptions/api.github.com/api.github.com.yaml`,
  );
  if (!response.ok) throw new Error(`GitHub OpenAPI download failed (HTTP ${response.status})`);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Bun.write(temporary, response, { createPath: true });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return Bun.file(path).text();
}

const parsers = [
  { name: "yaml", parse: (source: string) => parse(source) },
  { name: "js-yaml", parse: (source: string) => load(source) },
  { name: "Bun.YAML", parse: (source: string) => BunYAML.parse(source) },
  { name: "wasm-yaml", parse: parseWasm },
];

const source = await readGitHubOpenAPI();
group(`github (${new TextEncoder().encode(source).byteLength} bytes)`, () => {
  for (const parser of parsers) {
    bench(parser.name, () => do_not_optimize(parser.parse(source)));
  }
});

await run({ throw: true });

const expected = parse(source);
for (const parser of parsers.slice(1)) {
  deepStrictEqual(parser.parse(source), expected, parser.name);
}
