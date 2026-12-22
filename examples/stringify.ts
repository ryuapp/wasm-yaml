import { stringify } from "wasm-yaml";

const config = {
  server: { host: "localhost", port: 8080 },
  plugins: ["auth", "cache"],
};

console.log(stringify(config));
// server:
//   host: localhost
//   port: 8080
// plugins:
//   - auth
//   - cache
