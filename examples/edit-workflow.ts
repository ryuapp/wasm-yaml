import { parseDocument } from "wasm-yaml";

const doc = parseDocument(`name: "CI" # Required check
steps:
  - install
  - test
debug: true
`);

doc.set("name", "Verify");
doc.get("steps")!.splice(1, 0, "lint");
doc.delete("debug");

console.log(doc.toString());
// name: "Verify" # Required check
// steps:
//   - install
//   - lint
//   - test
