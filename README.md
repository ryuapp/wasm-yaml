# wasm-yaml

YAML parser and serializer in JavaScript, powered by Wasm.

## Installation

```sh
npm i wasm-yaml
```

## Usage

```ts
import { YAML } from "wasm-yaml";

using yaml = new YAML();
const result = yaml.parse(`
name: ci
on:
  push:
    branches:
      - main
`);
console.log(result); // { name: "ci", on: { push: { branches: ["main"] } } }
```

## License

MIT-0
