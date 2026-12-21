# wasm-yaml

YAML parser and serializer in JavaScript, powered by Wasm.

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

## License

MIT-0
