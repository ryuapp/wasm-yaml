# Migrating from js-yaml

This guide covers `js-yaml` 5.5.1. Install `wasm-yaml` with `npm install wasm-yaml`. The examples use ESM and Node.js 24.5 or later.

## Read and write YAML

For code that only uses `load`, `loadAll` and `dump`, you can keep the existing function names by changing the import.

```js
import { parse as load, parseAll as loadAll, stringify as dump } from "wasm-yaml";

const config = load("port: 8080");
console.log(dump(config)); // port: 8080

for (const doc of loadAll("name: api\n---\nname: worker")) {
  console.log(doc.name); // api, then worker
}
```

`parseAll()` returns an array. If you used a callback with an older version of `loadAll()`, iterate over the result. The entire input is parsed before the loop starts.

## Translate options

| js-yaml                              | wasm-yaml                                        |
| ------------------------------------ | ------------------------------------------------ |
| `schema: CORE_SCHEMA`                | `schema: "core"` (default for YAML 1.2)          |
| `schema: JSON_SCHEMA`                | `schema: "json"` (stricter about plain strings)  |
| `schema: FAILSAFE_SCHEMA`            | `schema: "failsafe"`                             |
| `schema: YAML11_SCHEMA`              | `version: "1.1"` for YAML 1.1 resolution         |
| `json: true` to allow duplicate keys | `uniqueKeys: false` for last-value-wins behavior |
| `indent: 4` in `dump()`              | `indent: 4` in `stringify()`                     |

### Keep plain strings with JSON-style values

With `JSON_SCHEMA`, js-yaml 5.5.1 accepts `foo: abc`. With `schema: "json"`, wasm-yaml rejects it. You can quote both strings (`"foo": "abc"`). Switching to the core schema also accepts plain strings, but it converts `0xFF`, `01` and `Null` to `255`, `1` and `null`.

To keep those strings, start with the failsafe schema and resolve only plain nulls, booleans and numbers. The number pattern also accepts a trailing decimal point, as in `1.`, to match js-yaml. Quoted scalars stay strings.

```js
import { parse } from "wasm-yaml";

const options = {
  schema: "failsafe",
  customTags: [
    { tag: "!null", default: true, test: /^null$/, resolve: () => null },
    { tag: "!bool", default: true, test: /^(?:true|false)$/, resolve: (s) => s === "true" },
    {
      tag: "!number",
      default: true,
      test: /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?$/,
      resolve: Number,
    },
  ],
};

console.log(parse('values: [abc, 0xFF, 01, Null, null, true, 1., "1"]', options));
// { values: ["abc", "0xFF", "01", "Null", null, true, 1, "1"] }
```

This approximates implicit scalar resolution. Test explicit tags and other schema-specific behavior against your own files.

### Merge keys and limits

Enable merge keys explicitly when reading YAML 1.2 files that use `<<`.

```js
import { parse } from "wasm-yaml";

const config = parse("defaults: &d { retries: 3 }\napi: { <<: *d }", { merge: true });
console.log(config.api.retries); // 3
```

Review limits separately. `maxAliasCount` limits expansion per anchor and defaults to 100. Set it to 0 to reject aliases. It uses a different counting rule from `maxAliases`. There are no direct options for `maxDepth` or `maxTotalMergeKeys`.

## Check behavior before switching

### Migrating from js-yaml v3 or v4

By default, both versions parse an unquoted date such as `2026-01-01` as a `Date` and apply `<<` merge keys. wasm-yaml defaults to YAML 1.2, so the date stays a string and `<<` is an ordinary key. Use `merge: true` for merges and convert known date fields in an adapter if your application expects `Date` objects.

Setting `version: "1.1"` also enables timestamps and merges, but it changes other values too. For example, an unquoted `yes` becomes `true`.

### Other differences

- **Empty input.** `load("")` throws in js-yaml 5.5.1. `parse("")` returns `null`. Use `parseAll(source).length` to distinguish an empty stream from a document containing `null`.
- **Unknown tags.** js-yaml can reject a tag such as `!Point`. wasm-yaml can return the underlying mapping without its tag. If tag names matter, inspect `parseDocument(source).get([])?.tag` for the root or use `parseEvents()` to inspect nested tags.
- **Errors.** Catch `YAMLParseError` instead of `YAMLException`. Its `line` and `column` start at 1. Its `byteOffset` starts at 0.
- **Output.** `stringify()` accepts `indent`, `schema`, `version` and `customTags`. Options such as `noRefs` and `skipInvalid` have no direct equivalent. For a targeted change that should preserve comments and quotes, use [document editing](./migration-yaml.md#edit-a-document).

## Port custom tags and events

Replace a schema extension with a `customTags` array. For a scalar, `resolve` receives decoded text. For a mapping or sequence, set `collection` to `"map"` or `"seq"`. The children are resolved first.

```js
import { parse, stringify } from "wasm-yaml";

const customTags = [
  {
    tag: "!url",
    resolve: (text) => new URL(text),
    identify: (value) => value instanceof URL,
    represent: (url) => url.href,
  },
];

const url = parse("!url https://example.org/", { customTags });
console.log(stringify(url, { customTags })); // !url https://example.org/
```

See [the mapping example](../examples/custom-tags.ts) for a custom class. If you consume js-yaml events, rewrite the consumer too. `parseEvents()` returns a single-use iterator with string event types and UTF-8 byte offsets. It scans the full input before iteration.
