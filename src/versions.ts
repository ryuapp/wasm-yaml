import type { YAMLVersion } from "./types.ts";
export const defaultVersion = "1.2";
const versions: YAMLVersion[] = ["1.0", "1.1", "1.2", "1.3-draft"];

export function versionCode(version: YAMLVersion) {
  const index = versions.indexOf(version);
  if (index < 0) throw new TypeError("Expected YAML version 1.0, 1.1, 1.2, or 1.3-draft");
  return index + 10;
}

export function versionName(code: number) {
  return versions[code - 10] ?? defaultVersion;
}

export function isLegacy(version?: YAMLVersion) {
  return version === "1.0" || version === "1.1";
}

export function numberText(value: number, legacy: boolean) {
  if (Number.isNaN(value)) return ".nan";
  if (value === Infinity) return ".inf";
  if (value === -Infinity) return "-.inf";
  if (Object.is(value, -0)) return "-0";
  const text = String(value);
  const exponent = text.indexOf("e");
  return legacy && exponent >= 0 && !text.includes(".")
    ? text.slice(0, exponent) + ".0" + text.slice(exponent)
    : text;
}

const legacyBooleans = /*#__PURE__*/ new Set(
  /*#__PURE__*/ "y Y yes Yes YES true True TRUE on On ON n N no No NO false False FALSE off Off OFF".split(
    " ",
  ),
);

function digit(code: number) {
  return code >= 48 && code <= 57;
}

function radixDigits(text: string, start: number, base: number, legacy: boolean) {
  for (let i = start; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (legacy && c === 95) continue;
    if (digit(c) && c - 48 < base) continue;
    const lower = c | 32;
    if (base !== 16 || lower < 97 || lower > 102) return false;
  }
  return start < text.length;
}

// Check the spelling, not the numeric value. Converting to Number would
// accept other syntaxes and lose information about the intended scalar type.
export function numberType(text: string, schema: "legacy" | "core" | "json") {
  const legacy = schema === "legacy";
  const json = schema === "json";
  const start = text[0] === "-" || (!json && text[0] === "+") ? 1 : 0;
  let i = start;
  if (!json) {
    if (!i && (text === ".nan" || text === ".NaN" || text === ".NAN")) return "float";
    if (text[i] === "." && text.length === i + 4) {
      const word = text.slice(i);
      if (word === ".inf" || word === ".Inf" || word === ".INF") return "float";
    }
    if (text[i] === "0" && (legacy || !i)) {
      const prefix = text[i + 1];
      if (prefix === "x" || prefix === (legacy ? "b" : "o")) {
        const base = prefix === "x" ? 16 : legacy ? 2 : 8;
        return radixDigits(text, i + 2, base, legacy) ? "int" : undefined;
      }
    }
  }
  let digits = 0;
  while (i < text.length) {
    if (digit(text.charCodeAt(i))) digits++;
    else if (!legacy || text[i] !== "_") break;
    i++;
  }
  if (json && (!digits || (digits > 1 && text[start] === "0"))) return;
  const sexagesimal = legacy && text[i] === ":";
  if (sexagesimal) {
    if (!digit(text.charCodeAt(start))) return;
    while (text[i] === ":") {
      i++;
      const first = text.charCodeAt(i++);
      if (!digit(first)) return;
      if (digit(text.charCodeAt(i))) {
        if (first > 53) return; // Each base-60 group is at most 59.
        i++;
      }
    }
  }
  if (i === text.length) {
    if (!digits || text[start] === "_") return;
    if (legacy && text[start] === "0" && (sexagesimal || !radixDigits(text, start, 8, true)))
      return;
    return "int";
  }
  if (text[i] === ".") {
    i++;
    if (json && !digit(text.charCodeAt(i))) return;
    while (i < text.length) {
      if (digit(text.charCodeAt(i))) digits++;
      else if (!legacy || text[i] !== "_") break;
      i++;
    }
    if (digits && i === text.length) return "float";
  } else if (legacy) return;
  if (!digits || sexagesimal || (text[i] !== "e" && text[i] !== "E")) return;
  i++;
  if (text[i] === "+" || text[i] === "-") i++;
  if (radixDigits(text, i, 10, false)) return "float";
}

export function legacyType(text: string) {
  if (!text || text === "~" || text === "null" || text === "Null" || text === "NULL") return "null";
  if (legacyBooleans.has(text)) return "bool";
  if (text[4] === "-" && isTimestamp(text)) return "timestamp";
  return numberType(text, "legacy") ?? "str";
}

function isTimestamp(text: string) {
  let i = 0;
  function field(min: number, max = min) {
    const start = i;
    while (i - start < max && digit(text.charCodeAt(i))) i++;
    return i - start < min ? NaN : Number(text.slice(start, i));
  }
  const year = field(4);
  if (text[i++] !== "-") return false;
  const month = field(1, 2);
  if (text[i++] !== "-") return false;
  const day = field(1, 2);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return false;
  if (i === text.length) return i === 10;
  const sep = i;
  while (i < text.length && "Tt \t".includes(text[i])) i++;
  if (
    i === sep ||
    !(field(1, 2) < 24) ||
    text[i++] !== ":" ||
    !(field(2) < 60) ||
    text[i++] !== ":" ||
    !(field(2) < 60)
  )
    return false;
  if (text[i] === ".") {
    i++;
    while (digit(text.charCodeAt(i))) i++;
  }
  if (i === text.length) return true;
  while (text[i] === " " || text[i] === "\t") i++;
  if (text[i] === "Z") return i + 1 === text.length;
  if (text[i] !== "+" && text[i] !== "-") return false;
  i++;
  if (!(field(1, 2) < 24)) return false;
  if (text[i] === ":") {
    i++;
    if (!(field(2) < 60)) return false;
  }
  return i === text.length;
}
