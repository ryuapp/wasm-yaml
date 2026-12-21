import { parseDocument } from "wasm-yaml";

const doc = parseDocument(`server:
  host: localhost
  # Development server
  port: 8080 # HTTP
`);

const port = doc.get("server")!.get("port")!;
port.headComment = " Local API server";
port.lineComment = " HTTP only";

console.log(doc.toString());
// server:
//   host: localhost
//   # Local API server
//   port: 8080 # HTTP only
