import { deepStrictEqual } from "node:assert";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { YAML as BunYAML } from "bun";
import { load } from "js-yaml";
import { bench, do_not_optimize, group, run } from "mitata";
import { YAML } from "wasm-yaml";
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
];

function parseWithNewInstance(source: string) {
  using instance = new YAML();
  return instance.parse(source);
}

const source = await readGitHubOpenAPI();
group(`github (${Buffer.byteLength(source)} bytes)`, () => {
  for (const parser of parsers) {
    bench(parser.name, () => do_not_optimize(parser.parse(source)));
  }
  bench("wasm-yaml (new per parse)", () => do_not_optimize(parseWithNewInstance(source)));
  bench("wasm-yaml (reused)", function* () {
    using instance = new YAML();
    yield () => do_not_optimize(instance.parse(source));
  });
});

await run({ throw: true });

using verificationInstance = new YAML();
const expected = parse(source);
for (const parser of parsers.slice(1)) {
  deepStrictEqual(parser.parse(source), expected, parser.name);
}
deepStrictEqual(verificationInstance.parse(source), expected, "wasm-yaml (new per parse)");
deepStrictEqual(verificationInstance.parse(source), expected, "wasm-yaml (reused)");
