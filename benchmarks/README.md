# YAML parse benchmarks

Run from the repository root with Bun on your PATH.

```sh
pnpm install
pnpm bench
```

Vite bundles the benchmark and all three parser packages before Bun runs it.
`Bun.YAML` is provided by the runtime.

The benchmark downloads a [pinned GitHub OpenAPI schema](https://github.com/github/rest-api-description/blob/b92256ce46b5b43d8b43e016c9a8158167a23b0a/descriptions/api.github.com/api.github.com.yaml) on the first run.
Subsequent runs read the same revision from `benchmarks/.cache/` and work offline.

Each parser receives the same string with its default options. The runner verifies
that the parsed results match after all timed runs. Mitata handles
warm-up, sampling, and reporting. File access and downloads happen
outside the timed callbacks.

- `wasm-yaml (reused)` measures parsing with an already initialized instance.
- `wasm-yaml (new per parse)` includes constructing a fresh instance, parsing,
  and disposing it on every iteration.

Both cases share the compiled Wasm module within the Bun process.
