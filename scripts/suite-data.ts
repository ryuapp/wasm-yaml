import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
export interface SuiteCase {
  id: string;
  name: string;
  source: string;
  invalid?: boolean;
  events?: string;
  expected?: unknown;
}

export function* cases(directory: string, id = ""): Generator<{ directory: string; id: string }> {
  if (id && existsSync(join(directory, "in.yaml"))) yield { directory, id };
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      yield* cases(join(directory, entry.name), id ? id + "/" + entry.name : entry.name);
    }
  }
}

export function expectedValue(directory: string) {
  const path = join(directory, "in.json");
  if (existsSync(path)) {
    const source = readFileSync(path, "utf8");
    try {
      return { value: JSON.parse(source) };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  // The data branch also contains event-only fixtures and concatenated JSON streams.
  return null;
}
