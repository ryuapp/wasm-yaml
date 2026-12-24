import type { CustomTag } from "./types.ts";

const emptyTags: readonly CustomTag[] = /*#__PURE__*/ Object.freeze([]);

export function checkedTags(tags?: readonly CustomTag[]): readonly CustomTag[] {
  if (tags === undefined) return emptyTags;
  if (!Array.isArray(tags)) throw new TypeError("customTags must be an array");
  for (const tag of tags) {
    if (
      typeof tag?.tag !== "string" ||
      typeof tag.resolve !== "function" ||
      (tag.collection !== undefined && tag.collection !== "map" && tag.collection !== "seq") ||
      (tag.test !== undefined && !(tag.test instanceof RegExp)) ||
      ((tag.identify !== undefined || tag.represent !== undefined) &&
        (typeof tag.identify !== "function" || typeof tag.represent !== "function"))
    )
      throw new TypeError("Invalid customTags definition");
  }
  return tags.length ? tags.slice() : emptyTags;
}

export function tagToken(name: string, legacy: boolean) {
  const encoded = encodeURI(name);
  if (!validUri(encoded)) throw new TypeError("Invalid custom tag name");
  if (!legacy && encoded.startsWith("!") && !encoded.includes("!", 1) && !encoded.includes(","))
    return encoded;
  return "!<" + encoded + ">";
}

export const tagPrefix = "tag:yaml.org,2002:";
export const tagUri = {
  seq: tagPrefix + "seq",
  map: tagPrefix + "map",
  omap: tagPrefix + "omap",
  pairs: tagPrefix + "pairs",
  set: tagPrefix + "set",
  binary: tagPrefix + "binary",
  merge: tagPrefix + "merge",
  timestamp: tagPrefix + "timestamp",
  str: tagPrefix + "str",
  null: tagPrefix + "null",
  bool: tagPrefix + "bool",
  int: tagPrefix + "int",
  float: tagPrefix + "float",
};

function letter(c: number) {
  return (c | 32) >= 97 && (c | 32) <= 122;
}

function alphanumeric(c: number) {
  return letter(c) || (c >= 48 && c <= 57);
}

function validHandle(handle: string) {
  if (!handle.startsWith("!") || !handle.endsWith("!")) return false;
  for (let i = 1; i < handle.length - 1; i++) {
    if (handle[i] !== "-" && !alphanumeric(handle.charCodeAt(i))) return false;
  }
  return true;
}

function validUri(uri: string) {
  const local = uri.startsWith("!");
  if (local ? uri.length < 2 : !letter(uri.charCodeAt(0))) return false;
  let scheme = !local;
  for (let i = 1; i < uri.length; i++) {
    if (alphanumeric(uri.charCodeAt(i))) continue;
    if (uri[i] === ":") scheme = false;
    else if (!(scheme ? "+.-" : "#;/?@&=+$,_.!~*'()[]%-").includes(uri[i])) return false;
  }
  return !scheme;
}

function validTagDate(date: string) {
  if (date.length !== 4 && date.length !== 7 && date.length !== 10) return false;
  for (let i = 0; i < date.length; i++) {
    if (i === 4 || i === 7 ? date[i] !== "-" : !"0123456789".includes(date[i])) return false;
  }
  return true;
}

export function readTagDirectives(
  first: number,
  read: (id: number, offset: number) => number,
  text: (start: number, end: number) => string,
  fail: (id: number, message: string) => never,
) {
  const handles = new Map<string, string>();
  for (let id = first; id; id = read(id, 16)) {
    const handle = text(read(id, 4), read(id, 8));
    if (!validHandle(handle) || handles.has(handle)) {
      fail(id, "Invalid or duplicate YAML tag handle");
    }
    handles.set(handle, text(read(id, 12), read(id, 20)));
  }
  return new Map([...handles].reverse());
}

export function resolveTag(
  token: string,
  handles: ReadonlyMap<string, string> | undefined,
  fail: (message: string) => never,
) {
  if (token === "!") return "!";
  let uri;
  if (token.startsWith("!<")) {
    uri = token.slice(2, -1);
    if (!validUri(uri)) {
      fail("Invalid YAML verbatim tag");
    }
  } else {
    const delimiter = token.indexOf("!", 1) + 1;
    const handle = token.slice(0, delimiter || 1);
    const suffix = token.slice(handle.length);
    if (!suffix || suffix.includes("!")) fail("Invalid YAML tag suffix");
    const prefix =
      handles?.get(handle) ?? (handle === "!!" ? tagPrefix : handle === "!" ? "!" : undefined);
    if (prefix === undefined) fail("Undeclared YAML tag handle");
    uri = prefix + suffix;
  }
  try {
    return decodeURIComponent(uri);
  } catch {
    fail("Invalid YAML tag URI");
  }
}

export function resolveLegacyTag(
  token: string,
  inheritedPrefix: string | undefined,
  fail: (message: string) => never,
) {
  if (token === "!" || token.startsWith("!<")) {
    return { tag: resolveTag(token, undefined, fail), prefix: inheritedPrefix };
  }
  let name = token.slice(1);
  let prefix = inheritedPrefix;
  const marker = name.indexOf("^");
  if (marker === 0) {
    if (!prefix) fail("YAML 1.0 tag has no enclosing prefix");
    name = prefix + name.slice(1);
  } else if (marker > 0) {
    prefix = name.slice(0, marker);
    name = prefix + name.slice(marker + 1);
  }
  if (!name) fail("Invalid YAML 1.0 tag");
  let tag;
  if (name[0] === "!") tag = "tag:private.yaml.org,2002:" + name.slice(1);
  else if (!name.includes("/") && !name.includes(":")) tag = tagPrefix + name;
  else {
    const slash = name.indexOf("/");
    const authority = name.slice(0, slash);
    const comma = authority.indexOf(",");
    const suffix = name.slice(slash + 1);
    if (
      slash < 1 ||
      !suffix ||
      comma === 0 ||
      (comma >= 0 && !validTagDate(authority.slice(comma + 1))) ||
      suffix.includes("\n") ||
      suffix.includes("\r") ||
      suffix.includes("\u2028") ||
      suffix.includes("\u2029")
    )
      fail("Invalid YAML 1.0 tag");
    tag = "tag:" + authority + (comma < 0 ? ".yaml.org,2002" : "") + ":" + suffix;
  }
  return { tag, prefix };
}
