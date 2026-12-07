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
  return legacy ? text.replace(/^(-?\d+)(e[+-]\d+)$/, "$1.0$2") : text;
}

const legacyTrue = /^(?:y|Y|yes|Yes|YES|true|True|TRUE|on|On|ON)$/;
const legacyFalse = /^(?:n|N|no|No|NO|false|False|FALSE|off|Off|OFF)$/;
const legacyInt =
  /^[+-]?(?:0b[01_]+|0[0-7_]+|0x[\da-fA-F_]+|0|[1-9][\d_]*(?::[0-5]?\d)+|[1-9][\d_]*)$/;
const legacyReal =
  /^[+-]?(?:[\d_]*\.[\d_]+|[\d_]+\.)(?:[eE][+-]?\d+)?$|^[+-]?\d[\d_]*(?::[0-5]?\d)+\.[\d_]*$/;
const special = /^(?:[+-]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const timestamp =
  /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt \t]+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d*))?(?:[ \t]*(Z|([-+])(\d{1,2})(?::(\d{2}))?))?)?$/;

export function legacyType(text: string) {
  if (/^(?:~|null|Null|NULL)?$/.test(text)) return "null";
  if (legacyTrue.test(text) || legacyFalse.test(text)) return "bool";
  if (legacyInt.test(text)) return "int";
  if (special.test(text) || (legacyReal.test(text) && /\d/.test(text.split(/[eE]/, 1)[0])))
    return "float";
  if (/^\d{4}-/.test(text) && isTimestamp(text)) return "timestamp";
  return "str";
}

function isTimestamp(text: string) {
  const match = timestamp.exec(text);
  if (!match || (match[4] === undefined && (match[2].length !== 2 || match[3].length !== 2)))
    return;
  const [, y, m, d, h = "0", min = "0", s = "0", , , , hours = "0", mins = "0"] = match;
  const date = new Date(0);
  date.setUTCFullYear(+y, +m - 1, +d);
  if (
    date.getUTCFullYear() !== +y ||
    date.getUTCMonth() !== +m - 1 ||
    date.getUTCDate() !== +d ||
    +h > 23 ||
    +min > 59 ||
    +s > 59 ||
    +hours > 23 ||
    +mins > 59
  )
    return;
  return true;
}
