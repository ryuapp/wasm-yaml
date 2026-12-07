import { YAML } from "wasm-yaml";

using yaml = new YAML();
const doc = yaml.parseDocument(`server:
  host: localhost
  # Development server
  port: 8080 # HTTP
`);

const port = doc.get("server")!.get("port")!;
port.commentBefore = " Local API server";
port.comment = " HTTP only";

console.log(doc.toString());
// server:
//   host: localhost
//   # Local API server
//   port: 8080 # HTTP only
