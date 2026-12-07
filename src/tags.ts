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

export function readTagDirectives(
  first: number,
  read: (id: number, offset: number) => number,
  text: (start: number, end: number) => string,
  fail: (id: number, message: string) => never,
) {
  const handles = new Map<string, string>();
  for (let id = first; id; id = read(id, 16)) {
    const handle = text(read(id, 4), read(id, 8));
    if (!/^!(?:!|[a-zA-Z0-9-]+!)?$/.test(handle) || handles.has(handle)) {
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
    if (
      !/^(?:!.+|[A-Za-z][A-Za-z0-9+.-]*:.*)$/.test(uri) ||
      /[^A-Za-z0-9#;/?:@&=+$,_.!~*'()[\]%-]/.test(uri)
    ) {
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
    const match = /^([^/,]+)(?:,(\d{4}(?:-\d{2}(?:-\d{2})?)?))?\/(.+)$/.exec(name);
    if (!match) fail("Invalid YAML 1.0 tag");
    const [, domain, date, suffix] = match;
    tag = "tag:" + (date ? domain + "," + date : domain + ".yaml.org,2002") + ":" + suffix;
  }
  return { tag, prefix };
}
