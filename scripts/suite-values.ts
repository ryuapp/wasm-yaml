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
        canonical: Uint8Array.from(Buffer.from(expected.canonical, "base64")),
        generic: Uint8Array.from(Buffer.from(expected.generic, "base64")),
      };
    }
    default:
      return expected;
  }
}
