import { parse } from "wasm-yaml";

const config = parse(
  `defaults: &defaults
  retries: 3
  timeout: 30
worker:
  <<: *defaults
  timeout: 60
`,
  { merge: true },
);

console.log(config);
// {
//   defaults: { retries: 3, timeout: 30 },
//   worker: { retries: 3, timeout: 60 }
// }
