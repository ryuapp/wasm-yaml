import { parseAll, parseAllDocuments } from "wasm-yaml";

const source = `name: api
replicas: 2
---
name: worker
replicas: 1 # Background jobs
`;

const docs = parseAllDocuments(source);
docs[1].set("replicas", 3);

const updated = docs.map((doc) => doc.toString()).join("");
console.log(updated);
// name: api
// replicas: 2
// ---
// name: worker
// replicas: 3 # Background jobs

console.log(parseAll(updated));
// [ { name: 'api', replicas: 2 }, { name: 'worker', replicas: 3 } ]
