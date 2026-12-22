import { YAML } from "wasm-yaml";

using yaml = new YAML();

const files = ["id: 9007199254740993", "id: 9007199254740995"];
const records = files.map((source) => yaml.parse(source, { integers: "bigint" }));

console.log(records); // [ { id: 9007199254740993n }, { id: 9007199254740995n } ]
