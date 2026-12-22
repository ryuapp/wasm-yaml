# wasm-yaml

YAML parser and serializer in JavaScript, powered by Wasm.  
It uses standard JavaScript and Web APIs, has zero dependencies, and doesn't rely on Node.js or any other specific runtime.

## Installation

```sh
npm i wasm-yaml
```

## Usage

```ts
import { parse } from "wasm-yaml";

const result = parse(`
name: ci
on:
  push:
    branches:
      - main
`);
console.log(result); // { name: "ci", on: { push: { branches: ["main"] } } }
```

`parse`, `parseAll`, `parseDocument`, `parseAllDocuments`, and `parseEvents` create a Wasm instance per call. To reuse an instance across calls, use `using yaml = new YAML()`.

See the [examples](https://github.com/ryuapp/wasm-yaml/tree/main/examples) for more ways to use wasm-yaml.

## Benchmarks

wasm-yaml is the fastest YAML parser for JavaScript in our [GitHub OpenAPI benchmark](https://github.com/ryuapp/yaml-benchmarks).

![Mean time to parse GitHub’s OpenAPI specification with wasm-yaml, Bun.YAML, js-yaml, and yaml. Lower is better.](https://raw.githubusercontent.com/ryuapp/yaml-benchmarks/refs/heads/main/benchmark.svg)

## Migration Guide

AI agents can refer to the following guides when migrating from another YAML library.

- [Migrating from js-yaml](https://github.com/ryuapp/wasm-yaml/blob/main/docs/migration-js-yaml.md)
- [Migrating from yaml](https://github.com/ryuapp/wasm-yaml/blob/main/docs/migration-yaml.md)

## License

MIT-0
