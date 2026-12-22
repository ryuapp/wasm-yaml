function decodeBase64(text: string) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

// The upstream JSON fixtures express these explicit YAML types using JSON values.
export function suiteValue(id: string, expected: unknown): unknown {
  switch (id) {
    case "2XXW":
      if (expected === null || typeof expected !== "object")
        throw new TypeError("Expected set keys");
      return new Set(Object.keys(expected));
    case "J7PZ":
      if (!Array.isArray(expected)) throw new TypeError("Expected ordered entries");
      return new Map(expected.flatMap((item: object) => Object.entries(item)));
    case "565N": {
      if (
        expected === null ||
        typeof expected !== "object" ||
        !("canonical" in expected) ||
        typeof expected.canonical !== "string" ||
        !("generic" in expected) ||
        typeof expected.generic !== "string"
      )
        throw new TypeError("Expected binary strings");
      return {
        ...expected,
        canonical: decodeBase64(expected.canonical),
        generic: decodeBase64(expected.generic),
      };
    }
    default:
      return expected;
  }
}
