# Migrating from yaml

This guide covers the npm package `yaml` 2.9.1. Install `wasm-yaml` with `npm install wasm-yaml`. The examples use ESM and Node.js 24.5 or later.

## Read and write YAML

If you only call `parse(source)` and `stringify(value)`, start by changing the import.

```js
import { parse, stringify } from "wasm-yaml";

const config = parse("port: 80");
config.port = 8080;
console.log(stringify(config)); // port: 8080
```

Use `parseAll(source)` for an array of JavaScript values or `parseAllDocuments(source)` for editable documents. Each standalone parse call creates a Wasm instance. For repeated calls, [reuse a YAML instance](../examples/reuse-instance.ts).

Use the standalone `stringify()` even when reusing a parser. To emit a YAML 1.1 directive, pass the version explicitly with `stringify(value, { version: "1.1" })`.

## Edit a document

In yaml v2, `doc.getIn(["server", "port"])` normally unwraps a scalar. In wasm-yaml, `doc.get(path)` returns a live node. Read its `value` to get the JavaScript value or assign to it to edit the document.

```js
import { parseDocument } from "wasm-yaml";

const doc = parseDocument("server:\n  port: 80 # local\n");
const port = doc.get(["server", "port"]);
if (port?.value === 80) {
  port.value = 8080;
  port.lineComment = " production";
}
console.log(doc.toString());
// server:
//   port: 8080 # production
```

| Task                           | yaml v2                       | wasm-yaml                    |
| ------------------------------ | ----------------------------- | ---------------------------- |
| Get the root node              | `doc.contents`                | `doc.get([])`                |
| Read the edited document as JS | `doc.toJS()`                  | `doc.get([])?.value`         |
| Resolve a nested scalar        | `doc.getIn(["a", "b"])`       | `doc.get(["a", "b"])?.value` |
| Get a nested node              | `doc.getIn(["a", "b"], true)` | `doc.get(["a", "b"])`        |
| Set a nested value             | `doc.setIn(["a", "b"], 1)`    | `doc.set(["a", "b"], 1)`     |
| Remove an entry                | `doc.deleteIn(["a", "b"])`    | `doc.delete(["a", "b"])`     |

For empty input (`parseDocument("")`), `doc.toJS()` returns `null` in yaml 2.9.1. In wasm-yaml there is no root node. Use `doc.get([])?.value ?? null` to preserve the previous result.

Use numbers for sequence indices, as in `doc.get(["services", 0, "port"])`. A missing node returns `undefined`. Check `doc.has(path)` to distinguish a missing entry from a YAML null.

### Comments and styles

- Use `headComment` for preceding comment lines, `lineComment` for a trailing inline comment and `footComment` for following lines. Omit the `#` and include any space you want after it.
- Replace `node.flow = true` with `node.style = "flow"`. Use `"block"` to switch back. Scalar styles are `"plain"`, `"single"`, `"double"`, `"literal"` and `"folded"`.
- Call `doc.toString()` to apply pending edits and return the YAML. Calling `stringify(doc.get([])?.value)` rebuilds the document and loses comments.

### Insert entries and follow aliases

`get()` follows the source structure. For `copy: *base`, read `doc.get("copy")?.value` and access its properties in JavaScript. The alias has no child nodes of its own. Likewise, when merges are enabled, read the containing mapping’s `value` to access inherited keys.

A mapping's `content` contains alternating key and value nodes. `splice()` counts mapping entries, so one key-value pair occupies one position. For a sequence, each position holds one item.

```js
import { parseDocument } from "wasm-yaml";

const doc = parseDocument('shared: &v "8.4.4" # pinned\ncatalog:\n  vite: *v\n');
const catalog = doc.get("catalog");
catalog.splice(0, 0, "typescript", "5.9.3");

const vite = catalog.get("vite");
const shared = doc.get("shared");
if (vite.kind === "alias" && vite.alias === shared.anchor) {
  shared.value = "9.0.0";
}
console.log(doc.toString());
// shared: &v "9.0.0" # pinned
// catalog:
//   typescript: 5.9.3
//   vite: *v
```

Edit the anchor to update all its aliases. Assigning a value to the alias itself replaces that reference. If the catalog is missing, `doc.set(["catalog", "vite"], "9.0.0")` creates the intermediate mapping.

## Translate options

| yaml                 | wasm-yaml            |
| -------------------- | -------------------- |
| `intAsBigInt: true`  | `integers: "bigint"` |
| `mapAsMap: true`     | `mappings: "map"`    |
| `merge: true`        | `merge: true`        |
| `uniqueKeys: false`  | `uniqueKeys: false`  |
| `schema: "yaml-1.1"` | `version: "1.1"`     |

Pass these options to `parse()` or `parseAll()`. Document parsing accepts only `version`. To apply other options after editing, call `parse(doc.toString(), options)`. A `%YAML` directive does not switch the selected version in wasm-yaml.

For custom tags, `resolve` receives decoded scalar text or a collection of resolved children. Use `identify` and `represent` for serialization. See [the custom tag example](../examples/custom-tags.ts).

## Sort keys before writing

`stringify()` has no direct equivalents for `sortMapEntries: true`, `lineWidth` or `blockQuote`. For lockfiles made up of plain objects, arrays and scalar values, sort each mapping before writing. A `Map` preserves the sorted order even for keys that look like array indices.

```js
import { stringify } from "wasm-yaml";

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value).sort();
  return new Map(keys.map((key) => [key, sortKeys(value[key])]));
}

const lock = { version: 1, packages: { web: "2.0.0", api: "1.0.0" } };
console.log(stringify(sortKeys(lock)));
// packages:
//   api: 1.0.0
//   web: 2.0.0
// version: 1
```

This preserves array order. It assumes a tree of plain data without shared references or cycles. Compare the parsed values and key order when migrating. Line wrapping and quoting can still differ from `yaml`.

## Check compatibility before switching

- Catch `YAMLParseError` around parsing and value access. There is no recoverable `doc.errors` list.
- **Unknown tags.** For `x: !foo bar`, both libraries return `"bar"` as the value of `x`. In yaml 2.9.1, `parseDocument()` also records an `Unresolved tag` warning in `doc.warnings`. wasm-yaml does not issue this warning. If your application needs it, inspect tags with `parseEvents(source)` and report any your application doesn't recognize.
- **Binary values.** On Node.js, parsing `x: !!binary Zm9v` produces a `Buffer` in yaml and a `Uint8Array` with the same bytes in wasm-yaml. Use `Buffer.from(value)` if a downstream API requires a `Buffer`.
- In a block mapping, indent a multiline flow collection's closing bracket or brace further than the parent key. For example, use `"colors: [\n  red,\n  blue\n  ]\n"`. Some inputs accepted by yaml with the closing bracket aligned to the key are rejected.
- Port traversal code to `node.content` or `parseEvents()`. Node ranges use UTF-16 offsets, while event offsets count UTF-8 bytes.
- Keep `yaml` for dependencies that import its node constructors, `visit`, `Parser`, `Composer` or CST tokens. A package-wide alias would also redirect those imports.
