import { parseEvents } from "wasm-yaml";

const source = `primary: &db localhost
replica: *db
backup: *db
`;

const aliases = [];
for (const event of parseEvents(source)) {
  if (event.type === "alias") aliases.push(event.name);
}

console.log(aliases); // [ 'db', 'db' ]
