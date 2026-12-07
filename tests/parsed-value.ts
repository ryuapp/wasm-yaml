function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
  );
}

export function record(value: unknown) {
  if (!isRecord(value)) throw new TypeError("Expected a parsed mapping");
  return value;
}

export function sequence(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError("Expected a parsed sequence");
  return value;
}

export function map(value: unknown): Map<unknown, unknown> {
  if (!(value instanceof Map)) throw new TypeError("Expected a parsed Map");
  return value;
}
