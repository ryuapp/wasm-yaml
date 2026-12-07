import { YAML, type ParseEvent } from "wasm-yaml";

const escapes: Record<string, string> = {
  "\0": "\\0",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
  "\\": "\\\\",
};
const styles = { plain: ":", single: "'", double: '"', literal: "|", folded: ">" };

function formatEvent(event: ParseEvent): string {
  const properties =
    ("anchor" in event ? " &" + event.anchor : "") + ("tag" in event ? " <" + event.tag + ">" : "");
  switch (event.type) {
    case "stream-start":
      return "+STR";
    case "stream-end":
      return "-STR";
    case "document-start":
      return event.explicit ? "+DOC ---" : "+DOC";
    case "document-end":
      return event.explicit ? "-DOC ..." : "-DOC";
    case "alias":
      return "=ALI *" + event.name;
    case "sequence-start":
      return "+SEQ" + (event.flow ? " []" : "") + properties;
    case "mapping-start":
      return "+MAP" + (event.flow ? " {}" : "") + properties;
    case "sequence-end":
      return "-SEQ";
    case "mapping-end":
      return "-MAP";
    case "scalar":
      return (
        "=VAL" +
        properties +
        " " +
        styles[event.style] +
        event.value.replace(/[\0\b\t\n\r\\]/g, (c) => escapes[c])
      );
  }
}

export function events(input: Uint8Array): string {
  using yaml = new YAML();
  return yaml.parseEvents(input).map(formatEvent).toArray().join("\n") + "\n";
}
