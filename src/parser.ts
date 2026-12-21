import {
  anchorDefinition,
  builtinTag,
  copyScanBuffer,
  createParserInstance,
  createStringOffset,
  createTextReader,
  findMappingKey,
  findOrderedEntry,
  isMergeKey,
  materialize,
  type PathReader,
  parseOptions,
  recordReader,
  scanInput,
  singleLineString,
  YAMLParseError,
} from "./runtime.ts";
import { scalarText } from "./scalar-text.ts";
import { quote, stringifyFragment } from "./emitter.ts";
import {
  beforeCommentEdit,
  inlineCommentEdit,
  applyEdit,
  insertEntry,
  SourceLines,
  removeEntry,
  type SourceEdit,
} from "./edits.ts";
import { readTagDirectives, resolveLegacyTag, resolveTag } from "./tags.ts";
import type { Scalar, YAMLVersion } from "./types.ts";
import { isLegacy, versionName } from "./versions.ts";

interface Properties {
  anchor?: string;
  tag?: string;
}

/** Half-open byte range in the original UTF-8 input. */
type SourceRange = readonly [start: number, end: number];

export type ParseEvent =
  | { type: "stream-start" | "stream-end" }
  | {
      type: "document-start";
      explicit: boolean;
      version: YAMLVersion;
      explicitVersion: boolean;
      tagDirectives: ReadonlyMap<string, string>;
      range: SourceRange;
    }
  | { type: "document-end"; explicit: boolean }
  | ({ type: "sequence-start" | "mapping-start"; flow: boolean; start: number } & Properties)
  | { type: "sequence-end" | "mapping-end"; end: number }
  | ({ type: "scalar"; value: string; style: Scalar["style"]; range: SourceRange } & Properties)
  | { type: "alias"; name: string; range: SourceRange };

type InstanceProvider = () => ReturnType<typeof createParserInstance> | null;

type DocumentPath = string | number | readonly (string | number)[];

function asPath(key: DocumentPath) {
  return typeof key === "object" ? key : [key];
}

export interface DocumentNode {
  /** Half-open UTF-16 offsets in the current document. nodeEnd includes trailing comments. */
  readonly range: readonly [start: number, valueEnd: number, nodeEnd: number];
  get(key: string | number): DocumentNode | undefined;
  set(key: string | number, value: unknown): this;
  has(key: string | number): boolean;
  delete(key: string | number): boolean;
  value: unknown;
  get comment(): string | undefined;
  set comment(value: string | null | undefined);
  get commentBefore(): string | undefined;
  set commentBefore(value: string | null | undefined);
  get style(): Scalar["style"] | undefined;
  set style(value: Scalar["style"]);
}

/** A source-preserving view of one YAML document. */
export class YAMLDocument {
  #events!: () => Generator<ParseEvent, void>;
  #lookup!: (path: readonly (string | number)[]) => Location;
  #version: YAMLVersion;
  #provider: InstanceProvider;
  #source!: string;
  #pending = false;
  // Record IDs and byte ranges belong to the last scan. Simple scalar edits
  // keep those IDs usable until a read needs the updated source.
  #edits = new Map<string, { edit: SourceEdit; value: unknown; style?: Scalar["style"] }>();

  #layoutEdit?: SourceEdit;
  #comments!: readonly SourceRange[];
  get comments(): readonly SourceRange[] {
    this.#ensureScanned();
    return this.#comments;
  }

  toString(): string {
    this.#flush();
    return this.#source;
  }

  constructor(
    source: string | Uint8Array,
    version: YAMLVersion,
    provider: InstanceProvider,
    deferred = false,
  ) {
    this.#version = version;
    this.#provider = provider;
    if (typeof source === "string" && deferred) {
      this.#source = source;
      this.#pending = true;
    } else this.#load(source, true);
  }

  #flush() {
    if (this.#layoutEdit) {
      const edit = this.#layoutEdit;
      this.#layoutEdit = undefined;
      this.#load(applyEdit(this.#lookup([]).bytes, [edit]), true);
      return;
    }
    if (!this.#edits.size) return;
    const edits = Array.from(this.#edits.values(), (item) => item.edit);
    edits.sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);
    const bytes = this.#lookup([]).bytes;
    // A rejected batch leaves the last valid document readable.
    this.#edits.clear();
    this.#load(applyEdit(bytes, edits), true);
  }

  #ensureScanned() {
    this.#flush();
    if (this.#pending) this.#load(this.#source);
  }

  #load(source: string | Uint8Array, single = false) {
    const shared = this.#provider();
    const parser = shared ?? createParserInstance();
    const scan = scanInput(parser, source, this.#version, -1, true, true);
    const { root, sourceText } = scan;
    if (single) {
      const read = recordReader(parser);
      const first = read(root, 12);
      const second = first && read(first, 16);
      if (second) {
        const range = read(read(second, 12), 16);
        throw new YAMLParseError(
          "Expected a single YAML document",
          scan.bytes,
          read(range, 4),
          this.#version,
        );
      }
    }
    const buffer = shared
      ? copyScanBuffer(parser, scan.bytes.length, scan.offsets)
      : parser.memory.buffer;
    const bytes = new Uint8Array(buffer, 0, scan.bytes.length);
    const read = recordReader(parser, buffer);
    const comments: SourceRange[] = [];
    for (let id = parser.commentHead.value; id; id = read(id, 16)) {
      comments.push([read(id, 4), read(id, 8)]);
    }
    this.#pending = false;
    this.#source = sourceText;
    this.#comments = comments.reverse();
    const readText = createTextReader(buffer, scan.offsets, sourceText);
    this.#events = () => streamEvents(root, read, bytes, readText, this.#version);
    // Each immutable snapshot owns its index. Only record IDs up to the
    // furthest requested item are kept; values are still decoded on demand.
    let sequences: Map<number, number[]>;
    const reader: Location["reader"] = {
      offset: scan.offsets ? createStringOffset(buffer, scan.offsets) : (pos) => pos,
      readText,
      sequenceItems(id, through) {
        sequences ??= new Map();
        let items = sequences.get(id);
        if (!items) sequences.set(id, (items = []));
        if (through >= items.length) {
          let item = items.length ? read(items[items.length - 1], 16) : read(id, 12);
          while (item && items.length <= through) {
            items.push(item);
            item = read(item, 16);
          }
        }
        return items;
      },
    };
    const doc = read(root, 12);
    const version = this.#version;
    const directives = doc ? read(doc, 20) : 0;
    function fail(id: number, message: string): never {
      throw new YAMLParseError(message, bytes, read(id, 4), version);
    }
    function content(id: number, kind: number) {
      return scalarText(id, kind, read, readText, bytes, (message) => fail(id, message));
    }
    let resolvedKeys: Map<number, unknown>;
    function resolveKey(raw: number) {
      const key = unwrap(raw, read);
      const kind = read(key) & 255;
      if (![1, 2, 3, 6].includes(kind)) return undefined;
      if (raw === key && (kind !== 1 || read(key) >>> 8 === singleLineString)) {
        return content(key, kind);
      }
      resolvedKeys ??= new Map();
      if (!resolvedKeys.has(raw)) {
        resolvedKeys.set(
          raw,
          materialize(read, bytes, readText, raw, parseOptions(undefined, version), directives),
        );
      }
      return resolvedKeys.get(raw);
    }
    function mappingKey(key: number) {
      if (isLegacy(version) && isMergeKey(key, read, content)) return undefined;
      return resolveKey(key);
    }
    function orderedSource(item: number) {
      return (read(item) & 255) === 9 ? anchorDefinition(read(item, 4), read) : item;
    }
    this.#lookup = (path) => {
      if (!doc) {
        return {
          id: 0,
          raw: 0,
          depth: 0,
          size: 0,
          parent: 0,
          entry: 0,
          docRoot: 0,
          reader,
          directives: 0,
          sourceText,
          version: this.#version,
          read,
          bytes,
        };
      }
      let id = unwrap(read(doc, 12), read);
      let parent = 0;
      let entry = 0;
      let raw = read(doc, 12);
      let depth = 0;
      let size = 0;
      let ordered: Location["ordered"];
      for (const segment of path) {
        const kind = read(id) & 255;
        let child = read(id, 12);
        size = 0;
        let first = child;
        if (kind === 4 && builtinTag(raw, read) === "omap") {
          const hit = findOrderedEntry(
            id,
            segment,
            read,
            (item) => ({ id: unwrap(orderedSource(item), read) }),
            (key) => resolveKey(orderedSource(key)),
            fail,
          );
          if (!hit) break;
          // An aliased entry owns only the alias token here. Replacing it must
          // leave the anchor definition and other consumers untouched.
          const alias = (read(hit.item) & 255) === 9;
          ordered = { parent: id, entry: hit.item, implicit: !hit.value, alias };
          parent = hit.value && !alias ? hit.entry.id : id;
          entry = alias ? hit.item : hit.key;
          raw = alias ? hit.item : hit.value || hit.item;
          id = unwrap(raw, read);
          depth++;
          if (!hit.value) break;
          continue;
        } else if (
          kind === 4 &&
          typeof segment === "number" &&
          Number.isSafeInteger(segment) &&
          segment >= 0
        ) {
          const items = reader.sequenceItems(id, segment);
          child = items[segment];
          size = items.length;
          first = child;
        } else if (kind === 5) {
          first = findMappingKey(child, read, segment, mappingKey);
          child = first && read(first, 16);
        } else break;
        if (!child) break;
        ordered = undefined;
        depth++;
        parent = id;
        entry = first;
        raw = child;
        id = unwrap(child, read);
      }
      return {
        id,
        ordered,
        raw,
        depth,
        size,
        parent,
        entry,
        version,
        read,
        bytes,
        docRoot: read(doc, 12),
        reader,
        directives,
        sourceText,
      };
    };
  }

  /** Read a resolved JavaScript value without advancing the event iterator. */
  getValue(path: readonly (string | number)[]): unknown {
    this.#ensureScanned();
    return this.#readValue(path);
  }

  #readValue(path: readonly (string | number)[]) {
    const loc = this.#lookup([]);
    if (!loc.docRoot) return undefined;
    return materialize(
      loc.read,
      loc.bytes,
      loc.reader.readText,
      loc.docRoot,
      parseOptions(undefined, loc.version),
      loc.directives,
      { path, reader: loc.reader },
    );
  }

  /** Set or create a value in this document. */
  set(key: DocumentPath, value: unknown): this {
    const path = asPath(key);
    const node = this.get(path);
    if (node) {
      node.value = value;
      return this;
    }
    this.#ensureScanned();
    const loc = this.#lookup(path);
    this.#layoutEdit = setEdit(loc, path, value);
    return this;
  }

  /** Check whether a path exists, including entries with null values. */
  has(key: DocumentPath): boolean {
    const path = asPath(key);
    if (this.#pending || this.#layoutEdit) this.#ensureScanned();
    const first = this.#lookup(path);
    return first.id !== 0 && first.depth === path.length;
  }

  /** Return a live handle to the node at a source path. */
  get(key: DocumentPath): DocumentNode | undefined {
    return this.has(key) ? YAMLDocument.#node(this, [...asPath(key)]) : undefined;
  }

  static #node(doc: YAMLDocument, path: readonly (string | number)[]): DocumentNode {
    function current() {
      if (doc.#layoutEdit) doc.#flush();
      const loc = doc.#lookup(path);
      if (loc.depth !== path.length) throw new RangeError("The node no longer exists");
      return loc;
    }
    // Only batch disjoint scalar tokens and their block-entry comment slots.
    // Structural writes and flow layout changes need current offsets.
    function batchable(loc: Location) {
      const kind = loc.read(loc.id) & 255;
      return (
        !loc.ordered?.implicit &&
        (kind === 1 || kind === 2 || kind === 3) &&
        loc.raw === loc.id &&
        loc.read(loc.id, 4) < loc.read(loc.id, 8) &&
        (!loc.parent || !(loc.read(loc.parent, 8) & 1))
      );
    }
    function commentKey(loc: Location, before: boolean) {
      return `${loc.id}:${before ? "commentBefore" : "comment"}`;
    }
    function writeComment(before: boolean, value: string | null | undefined) {
      let loc = current();
      const batch = batchable(loc);
      if (!batch) {
        doc.#flush();
        loc = current();
      }
      const edit = commentEdit(loc, before, value ?? null);
      if (!edit) throw new RangeError("A root block collection has no inline comment position");
      if (batch) {
        const normalized = value
          ?.toWellFormed()
          .replace(isLegacy(loc.version) ? /\r\n|[\r\u0085\u2028\u2029]/g : /\r\n?/g, "\n");
        doc.#edits.set(commentKey(loc, before), { edit, value: normalized });
      } else doc.#layoutEdit = edit;
    }
    function commentEdit(loc: Location, before: boolean, value: string | null) {
      const lines = new SourceLines(loc.bytes, isLegacy(loc.version));
      if (before) return beforeCommentEdit(lines, doc.#comments, entryStart(loc), value);
      const end = inlinePosition(loc);
      if (end !== undefined) {
        const kind = loc.read(loc.id) & 255;
        const blockCollection = (kind === 4 || kind === 5) && !(loc.read(loc.id, 8) & 1);
        return inlineCommentEdit(lines, doc.#comments, end, value, blockCollection);
      }
    }
    function readComment(before: boolean) {
      let loc = current();
      const pending = doc.#edits.get(commentKey(loc, before));
      if (pending) return typeof pending.value === "string" ? pending.value : undefined;
      doc.#flush();
      loc = current();
      const edit = commentEdit(loc, before, null);
      if (!edit) return undefined;
      const [start, end] = edit.range;
      const rows = doc.#comments.filter(([hash]) => hash >= start && hash < end);
      if (rows.length)
        return rows
          .map(([hash, stop]) => new TextDecoder().decode(loc.bytes.subarray(hash + 1, stop)))
          .join("\n");
    }
    return {
      get range(): DocumentNode["range"] {
        doc.#flush();
        const loc = current();
        const { offset } = loc.reader;
        const [start, end, tail] = documentNodeRange(loc);
        return [offset(start), offset(end), offset(tail)];
      },
      get(key) {
        current();
        return doc.get([...path, key]);
      },
      set(key, value) {
        current();
        doc.set([...path, key], value);
        return this;
      },
      has(key) {
        current();
        return doc.has([...path, key]);
      },
      delete(key) {
        current();
        return doc.delete([...path, key]);
      },
      get value() {
        const pending = doc.#edits.get(`${current().id}:value`);
        return pending ? pending.value : doc.getValue(path);
      },
      set value(value: unknown) {
        let loc = current();
        if (
          batchable(loc) &&
          (value === null ||
            typeof value === "number" ||
            typeof value === "boolean" ||
            typeof value === "string")
        ) {
          const key = `${loc.id}:value`;
          const edit = setEdit(loc, path, value, doc.#edits.get(key)?.style)!;
          doc.#edits.set(key, {
            edit,
            style: edit.text.startsWith('"')
              ? "double"
              : edit.text.startsWith("'")
                ? "single"
                : "plain",
            value: typeof value === "string" ? value.toWellFormed() : value,
          });
        } else {
          doc.#flush();
          loc = current();
          doc.#layoutEdit = setEdit(loc, path, value)!;
        }
      },
      get comment(): string | undefined {
        return readComment(false);
      },
      set comment(value: string | null | undefined) {
        writeComment(false, value);
      },
      get commentBefore(): string | undefined {
        return readComment(true);
      },
      set commentBefore(value: string | null | undefined) {
        writeComment(true, value);
      },
      get style(): Scalar["style"] | undefined {
        const loc = current();
        if (loc.ordered?.implicit) return undefined;
        const pending = doc.#edits.get(`${loc.id}:value`);
        if (pending) return pending.style;
        const kind = loc.read(loc.id) & 255;
        if ([1, 2, 3, 6].includes(kind)) return scalarStyle(kind, loc.bytes[loc.read(loc.id, 4)]);
      },
      set style(style: Scalar["style"]) {
        let loc = current();
        if (batchable(loc)) {
          const pending = doc.#edits.get(`${loc.id}:value`);
          const value = pending ? pending.value : doc.#readValue(path);
          if (typeof value === "string") {
            let text: string | undefined;
            if (style === "double") text = quote(value);
            else if (style === "single" && !/[\p{Cc}\u2028\u2029]/u.test(value))
              text = singleQuote(value);
            else if (style === "plain" && stringifyFragment(value, loc.version) === value)
              text = value;
            if (text !== undefined) {
              const old =
                pending?.style ??
                scalarStyle(loc.read(loc.id) & 255, loc.bytes[loc.read(loc.id, 4)]);
              if (style !== old)
                doc.#edits.set(`${loc.id}:value`, {
                  edit: { range: nodeRange(loc.id, loc.read), text },
                  value,
                  style,
                });
              return;
            }
          }
        }
        doc.#flush();
        loc = current();
        const value = doc.#readValue(path);
        if (typeof value !== "string" || (loc.read(loc.id) & 255) === 9)
          throw new TypeError("Only string scalars have an editable style");
        const edit = scalarStyleEdit(loc, style, value);
        if (edit) {
          const candidate = new YAMLDocument(
            applyEdit(loc.bytes, [edit]),
            doc.#version,
            doc.#provider,
            true,
          );
          if (candidate.getValue(path) !== value)
            throw new RangeError("This style cannot represent this string at the selected path");
          doc.#source = candidate.#source;
          doc.#lookup = candidate.#lookup;
          doc.#comments = candidate.#comments;
          doc.#events = candidate.#events;
        }
      },
    };
  }

  /** Remove an entry and return whether it existed. Deleting the root sets it to null. */
  delete(key: DocumentPath): boolean {
    const path = asPath(key);
    this.#ensureScanned();
    const loc = this.#lookup(path);
    if (!loc.id || loc.depth !== path.length) return false;
    if (!loc.parent) {
      this.set([], null);
      return true;
    }
    const { parent, entry } = loc.ordered ?? loc;
    const collection = layout(parent, loc.read);
    const lines = new SourceLines(loc.bytes, isLegacy(loc.version));
    const edit = removeEntry(collection, entry, lines, path.length > 1, this.#comments);
    if (!collection.flow) {
      const previous = collection.items.find((item) => item.end === edit.range[0]);
      if (previous) {
        const tail = lastContent(previous.value, loc.read);
        if (
          (loc.read(tail) & 255) === 6 &&
          loc.bytes.subarray(loc.read(tail, 4), blockHeaderEnd(tail, loc.read)).includes(43)
        ) {
          edit.range = [edit.range[0], lines.afterBlankLines(edit.range[1])];
        }
      }
    }
    this.#layoutEdit = checkAliases(loc, edit);
    return true;
  }

  events() {
    this.#ensureScanned();
    return this.#events();
  }
}

type ReadRecord = (id: number, offset?: number) => number;

interface Location {
  ordered?: { parent: number; entry: number; implicit: boolean; alias: boolean };
  reader: PathReader & { offset: (pos: number) => number };
  directives: number;
  docRoot: number;
  sourceText: string;
  id: number;
  raw: number;
  parent: number;
  entry: number;
  depth: number;
  size: number;
  version: YAMLVersion;
  read: ReadRecord;
  bytes: Uint8Array;
}

function blockHeaderEnd(id: number, read: ReadRecord) {
  return read(id, 4) + ((read(id) >>> 8) & 255);
}

function lastContent(id: number, read: ReadRecord) {
  while ([4, 5].includes(read(id) & 255)) {
    let child = read(id, 12);
    if (!child) break;
    while (read(child, 16)) child = read(child, 16);
    id = unwrap(child, read);
  }
  return id;
}

function inlinePosition(loc: Location) {
  const { id, raw, parent, read } = loc;
  const kind = read(id) & 255;
  const [start, contentEnd] = contentRange(id, read);
  let end = contentEnd;
  if (kind === 6) {
    end = blockHeaderEnd(id, read);
  } else if (parent && (start === end || ((kind === 4 || kind === 5) && !(read(id, 8) & 1)))) {
    end = read(raw, 24);
    for (let property = raw; property !== id; property = read(property, 12))
      end = read(property, 8);
    if ((read(parent) & 255) === 4 && raw === id) end = entryStart(loc) + 1;
  } else if (!parent && (kind === 4 || kind === 5) && !(read(id, 8) & 1)) {
    return undefined;
  }
  return end;
}

function entryStart(loc: Location) {
  if (loc.parent) return loc.read(loc.entry, 24);
  return loc.read(loc.raw, 4) - Number((loc.read(loc.raw) & 255) === 8);
}

function scalarStyleEdit(
  loc: Location,
  style: Scalar["style"],
  value: string,
): SourceEdit | undefined {
  const { read, id, bytes } = loc;
  const kind = read(id) & 255;
  const start = read(id, 4);
  let end = read(id, 8);
  const oldStyle = scalarStyle(kind, bytes[start]);
  if (style === oldStyle) return;
  const lines = new SourceLines(bytes, isLegacy(loc.version));
  const newline = lines.newline(lines.start(start));
  const entry = entryStart(loc);
  const indent = " ".repeat(2 + (loc.parent ? entry - lines.start(entry) : 0));
  const block = style === "literal" || style === "folded";
  let suffix = "";
  if (kind === 6 || block) {
    const headerEnd = kind === 6 ? blockHeaderEnd(id, read) : end;
    let at = headerEnd;
    while (bytes[at] === 32 || bytes[at] === 9) at++;
    if (bytes[at] === 35) while (at < bytes.length && !lines.breakAt(at)) at++;
    suffix = new TextDecoder().decode(bytes.subarray(headerEnd, at));
    if (block && kind !== 6) {
      if (loc.parent && read(loc.parent, 8) & 1)
        throw new RangeError("Block scalar styles require a block context");
      end = at + lines.breakAt(at);
    }
  }

  let text: string;
  if (block) {
    const rows = value.split("\n");
    if (value.endsWith("\n")) rows.pop();
    const chomp = !value.endsWith("\n") ? "-" : value === "\n" || value.endsWith("\n\n") ? "+" : "";
    if (chomp === "+") end = lines.afterBlankLines(end);
    let body = "";
    let previous = "";
    for (const row of rows) {
      if (row && style === "folded" && previous && !/^[ \t]/.test(previous) && !/^[ \t]/.test(row))
        body += newline;
      body += indent + row + newline;
      if (row) previous = row;
    }
    text = (style === "folded" ? ">" : "|") + "2" + chomp + suffix + newline + body;
  } else {
    if (style === "double") text = quote(value);
    else if (style === "plain" || style === "single") {
      text = value.replace(/\n+/g, (breaks) => newline.repeat(breaks.length + 1) + indent);
      if (style === "single") text = singleQuote(text);
    } else throw new TypeError("Unknown YAML scalar style");
    if (kind === 6) text += suffix + (lines.breakBefore(end) ? newline : "");
  }
  return { range: [start, end], text };
}

function scalarStyle(kind: number, first: number): Scalar["style"] {
  if (kind === 6) return first === 124 ? "literal" : "folded";
  return kind === 3 ? "double" : kind === 2 ? "single" : "plain";
}

function singleQuote(value: string) {
  return "'" + value.replaceAll("'", "''") + "'";
}

function quotedReplacement(
  value: string,
  style: Scalar["style"],
  loc: Location,
  lines: SourceLines,
) {
  if (style === "double") return quote(value);
  if (style !== "single") return;
  // Single quotes cannot escape control characters or whitespace lost to line folding.
  if (/(?![\t\n])\p{Cc}|[\u2028\u2029\ufffe\uffff]|[ \t]\n|\n[ \t]/u.test(value))
    return quote(value);
  if (value.includes("\n")) {
    const entry = entryStart(loc);
    const newline = lines.newline(lines.start(entry));
    const indent = " ".repeat(2 + (loc.parent ? entry - lines.start(entry) : 0));
    value = value.replace(/\n+/g, (breaks) => newline.repeat(breaks.length + 1) + indent);
  }
  return singleQuote(value.toWellFormed());
}

function setEdit(
  loc: Location,
  path: readonly (string | number)[],
  value: unknown,
  pendingStyle?: Scalar["style"],
): SourceEdit | undefined {
  const { id, read, bytes, version } = loc;
  const lines = new SourceLines(bytes, isLegacy(version));
  let depth = loc.depth;
  const existing = depth === path.length;
  const kind = read(id) & 255;
  const empty = !id || loc.ordered?.implicit || (kind === 1 && read(id, 4) === read(id, 8));
  const orderedMap = kind === 4 && builtinTag(loc.raw, read) === "omap";
  if (!existing && !empty) {
    const segment = path[depth];
    if (kind !== 5 && !orderedMap && !(kind === 4 && segment === loc.size)) return;
    depth++;
  }
  for (let i = path.length - 1; i >= depth; i--) {
    const segment = path[i];
    if (typeof segment === "string") value = new Map([[segment, value]]);
    else if (segment === 0) value = [value];
    else return;
  }
  if (!existing && orderedMap) value = new Map([[path[loc.depth], value]]);
  if (loc.ordered?.alias) value = new Map([[path[loc.depth - 1], value]]);
  let anchor = 0;
  let tag = 0;
  if ((existing || empty) && !loc.ordered?.implicit) {
    for (let property = loc.raw; property !== id; property = read(property, 12)) {
      if ((read(property) & 255) === 8) anchor = property;
      else tag = property;
    }
  }
  const anchorName = anchor
    ? new TextDecoder().decode(bytes.subarray(read(anchor, 4), read(anchor, 8)))
    : "";
  let verbatim = false;
  for (let directive = loc.directives; directive; directive = read(directive, 16)) {
    if (loc.reader.readText(read(directive, 4), read(directive, 8)) === "!!") {
      verbatim = true;
      break;
    }
  }
  const quoted =
    existing && !empty && typeof value === "string"
      ? quotedReplacement(value, pendingStyle ?? scalarStyle(kind, bytes[read(id, 4)]), loc, lines)
      : undefined;
  let text = quoted ?? stringifyFragment(value, version, loc.sourceText, anchorName, verbatim);
  if (loc.ordered?.alias) return { range: aliasRange(id, read), text };
  if (loc.ordered?.implicit) {
    const end = nodeRange(id, read)[1];
    return { range: [end, end], text: ": " + text };
  }
  if (!id) {
    const end = bytes.length;
    if (end && !lines.breakBefore(end)) text = "\n" + text;
    return { range: [end, end], text };
  }
  if (!existing && !empty) {
    const segment = path[loc.depth];
    const key = kind === 5 ? stringifyFragment(segment, version) : undefined;
    const edit = insertEntry(layout(id, read), text, lines, key);
    if (edit.range[0] === bytes.length && !lines.breakBefore(bytes.length)) {
      // A new separator at EOF would become part of an unterminated block scalar.
      const tail = lastContent(id, read);
      if ((read(tail) & 255) === 6 && read(tail, 8) === bytes.length) {
        const body = read(tail, 12);
        const lastLine = bytes.subarray(Math.max(body, lines.start(bytes.length)));
        if (lastLine.some((byte) => byte !== 32)) {
          const start = read(tail, 4) + 1;
          const end = blockHeaderEnd(tail, read);
          const token = new TextDecoder().decode(bytes.subarray(start, end));
          if (!token.includes("-")) {
            return {
              range: [start, bytes.length],
              text:
                token.replace("+", "") +
                "-" +
                new TextDecoder().decode(bytes.subarray(end)) +
                edit.text,
            };
          }
        }
      }
    }
    return edit;
  }
  let [start, end] = contentRange(id, read);
  // Keep the original anchor in the source, including its position relative to comments.
  if (anchor && quoted === undefined) text = text.slice(anchorName.length + 2);
  if (kind === 6) {
    // Replacing the block also consumes its header, including the inline comment.
    const headerEnd = blockHeaderEnd(id, read);
    const nextLine = lines.after(headerEnd);
    text += new TextDecoder().decode(
      bytes.subarray(headerEnd, nextLine - lines.breakBefore(nextLine)),
    );
  }
  if (loc.raw !== id && empty) {
    // Insert at the last property, before any trailing comment on the empty node.
    const last = anchor && read(anchor, 12) === id ? anchor : tag;
    start = end = read(last, 8);
    if (last === anchor) text = " " + text;
  } else if (empty && loc.parent) {
    const mapping = (read(loc.parent) & 255) === 5;
    const indicator = read(loc.raw, 24);
    start = end = mapping
      ? indicator || contentRange(unwrap(loc.entry, read), read)[1]
      : indicator + 1;
    let separator = " ";
    if (mapping && !indicator) {
      const collection = layout(loc.parent, read);
      separator = collection.flow
        ? ": "
        : "\n" + " ".repeat(collection.start - lines.start(collection.start)) + ": ";
    }
    text = separator + text;
  } else if (
    loc.parent &&
    kind === 4 &&
    !(read(id, 8) & 1) &&
    (read(loc.parent) & 255) === 5 &&
    start - lines.start(start) === read(loc.entry, 24) - lines.start(read(loc.entry, 24))
  ) {
    text = "  " + text;
  }
  if (tag) {
    // Drop only the obsolete tag and its horizontal separator.
    let after = read(tag, 8);
    while (after < start && (bytes[after] === 32 || bytes[after] === 9)) after++;
    text = loc.reader.readText(after, start) + text;
    start = read(tag, 4);
  }
  while (end > start && lines.breakBefore(end)) end -= lines.breakBefore(end);
  if (empty && !loc.parent && loc.raw === id && start === end) {
    if (start && !lines.breakBefore(start)) text = "\n" + text;
    if (end < bytes.length) text += "\n";
  }
  return checkAliases(loc, { range: [start, end], text }, anchor);
}

function checkAliases(loc: Location, edit: SourceEdit, retainedAnchor = 0) {
  const [start, end] = edit.range;
  if (!loc.bytes.subarray(start, end).includes(38)) return edit;
  const { read } = loc;
  visit(loc.docRoot);
  return edit;

  function visit(id: number) {
    const kind = read(id) & 255;
    if (kind === 9) {
      const alias = read(id, 8) - 1;
      const target = read(id, 4);
      const anchor = read(target, 4) - 1;
      if (
        (alias < start || alias >= end) &&
        target !== retainedAnchor &&
        anchor >= start &&
        anchor < end
      )
        throw new RangeError("Cannot remove an anchor referenced outside the edit");
    } else if (kind === 8 || kind === 10) visit(read(id, 12));
    else if (kind === 4 || kind === 5) {
      for (let child = read(id, 12); child; child = read(child, 16)) visit(child);
    }
  }
}

// Empty nodes may point at the next token after whitespace and comments.
// Use their entry indicator when computing the end of editable block content.
function contentRange(id: number, read: ReadRecord): SourceRange {
  const kind = read(id) & 255;
  if ((kind !== 4 && kind !== 5) || read(id, 8) >>> 1) return nodeRange(id, read);
  const entries = layout(id, read);
  // Block collections have at least one entry; empty collections use flow syntax.
  return [entries.start, entries.items.at(-1)!.end];
}

function layout(id: number, read: ReadRecord) {
  const mapping = (read(id) & 255) === 5;
  const items = [];
  for (let entry = read(id, 12); entry;) {
    const raw = mapping ? read(entry, 16) : entry;
    const value = unwrap(raw, read);
    const [start, end] = contentRange(value, read);
    const indicator = read(entry, 24);
    const empty = start === end && (read(value) & 255) === 1;
    let emptyEnd = mapping
      ? read(raw, 24) || nodeRange(unwrap(entry, read), read)[1]
      : indicator + 1;
    if (empty) {
      for (let property = raw; property !== value; property = read(property, 12)) {
        emptyEnd = read(property, 8);
      }
    }
    items.push({ id: entry, value, start: indicator, end: empty ? emptyEnd : end });
    entry = read(raw, 16);
  }
  const flags = read(id, 8);
  const start = flags === 1 ? read(id, 24) : read(id, 4);
  return { mapping, flow: Boolean(flags & 1), start, close: (flags >>> 1) - 1, items };
}

function unwrap(id: number, read: ReadRecord): number {
  let kind = read(id) & 255;
  while (kind === 8 || kind === 10) {
    id = read(id, 12);
    kind = read(id) & 255;
  }
  return id;
}

function aliasRange(id: number, read: ReadRecord): SourceRange {
  const target = read(id, 4);
  const start = read(id, 8) - 1;
  return [start, start + 1 + read(target, 8) - read(target, 4)];
}

// Work in byte offsets until the three boundaries are known. A block collection
// ends with its last child's trailing trivia, not with the last scalar token.
function documentNodeRange(loc: Location): readonly [number, number, number] {
  const { bytes, read } = loc;
  const lines = new SourceLines(bytes, isLegacy(loc.version));
  function spaces(at: number) {
    while (bytes[at] === 32 || bytes[at] === 9) at++;
    return at;
  }
  function trailing(at: number, parent: number) {
    if (!parent || read(parent, 8) & 1) return at;
    const start = read(parent, 4);
    const indent = start - lines.start(start);
    let end = at;
    while (at < bytes.length) {
      const next = spaces(at);
      if (bytes[next] === 35 && next - at > indent) {
        at = lines.after(next);
        end = at;
      } else if (lines.breakAt(next)) at = next + lines.breakAt(next);
      else break;
    }
    return end;
  }
  function range(raw: number, parent: number): readonly [number, number, number] {
    const id = unwrap(raw, read);
    const kind = read(id) & 255;
    if (kind === 4 || kind === 5) {
      const flags = read(id, 8);
      if (!(flags & 1)) {
        let last = read(id, 12);
        while (read(last, 16)) last = read(last, 16);
        const end = range(last, id)[2];
        return [read(id, 4), end, trailing(end, parent)];
      }
    }
    let [start, end] = nodeRange(id, read);
    if (kind === 6) {
      // Except for keep-chomp, trailing blank lines belong to the surrounding document.
      if (((read(id) >>> 16) & 255) !== 43) {
        const body = read(id, 12);
        const indent = read(id, 20);
        while (end > body) {
          const last = end - lines.breakBefore(end);
          let at = last;
          while (last - at < indent && bytes[at - 1] === 32) at--;
          if (at <= body || !lines.breakBefore(at)) break;
          end = at;
        }
      }
      return [start, end, end];
    }
    if (start === end) {
      let at = read(raw, 24);
      if (!parent) {
        at = lines.start(0);
        while (at < bytes.length && bytes[at] !== 45) at = lines.after(at + 1);
        at = Math.min(at + 3, bytes.length);
      } else if ((read(parent) & 255) === 4) at++;
      for (let prop = raw; prop !== id; prop = read(prop, 12)) at = read(prop, 8);
      start = end = spaces(at);
      return [start, end, trailing(bytes[end] === 35 ? lines.after(end) : end, parent)];
    }
    const at = spaces(end);
    const tail = bytes[at] === 35 ? lines.after(at) : at + lines.breakAt(at);
    return [start, end, trailing(tail, parent)];
  }
  if (loc.ordered?.implicit) {
    const end = nodeRange(loc.id, read)[1];
    return [end, end, end];
  }
  return range(loc.raw, loc.parent);
}

function nodeRange(id: number, read: ReadRecord): SourceRange {
  const kind = read(id) & 255;
  if (kind === 9) return aliasRange(id, read);
  const start = read(id, 4);
  if (kind !== 4 && kind !== 5) return [start, read(id, 8)];
  let end = Math.max(start, read(id, 8) >>> 1);
  for (let child = read(id, 12); child; child = read(child, 16)) {
    end = Math.max(end, nodeRange(unwrap(child, read), read)[1]);
  }
  return [start, end];
}

export function* streamEvents(
  root: number,
  read: ReadRecord,
  bytes: Uint8Array,
  readText: ReturnType<typeof createTextReader>,
  version: YAMLVersion,
): Generator<ParseEvent, void> {
  yield { type: "stream-start" };
  let documentStart = 0;
  for (let doc = read(root, 12); doc; doc = read(doc, 16)) {
    const flags = read(doc, 4);
    const text = readText;
    const fail = (id: number, message: string): never => {
      throw new YAMLParseError(message, bytes, read(id, 4), version);
    };
    const handles = readTagDirectives(read(doc, 20), read, text, fail);
    const rootNode = read(doc, 12);
    const documentEnd = read(read(rootNode, 16), 8);
    yield {
      type: "document-start",
      explicit: Boolean(flags & 1),
      version: versionName(flags >>> 8),
      explicitVersion: Boolean(flags & 2),
      tagDirectives: new Map(handles),
      range: [documentStart, documentEnd],
    };
    documentStart = documentEnd;
    yield* node(rootNode);
    yield { type: "document-end", explicit: Boolean(read(doc, 8)) };

    function* node(id: number, prefix?: string): Generator<ParseEvent, number> {
      const properties: Properties = {};
      let kind = read(id) & 255;
      while (kind === 8 || kind === 10) {
        const token = text(read(id, 4), read(id, 8));
        const onError = (message: string) => fail(id, message);
        if (kind === 8) properties.anchor = token;
        else if (version === "1.0") {
          const resolved = resolveLegacyTag(token, prefix, onError);
          properties.tag = resolved.tag;
          prefix = resolved.prefix;
        } else properties.tag = resolveTag(token, handles, onError);
        id = read(id, 12);
        kind = read(id) & 255;
      }
      if (kind === 9) {
        const target = read(id, 4);
        const range = aliasRange(id, read);
        yield { type: "alias", name: text(read(target, 4), read(target, 8)), range };
        return range[1];
      } else if (kind === 4 || kind === 5) {
        const start = read(id, 4);
        let end = Math.max(start, read(id, 8) >>> 1);
        yield {
          type: kind === 4 ? "sequence-start" : "mapping-start",
          flow: Boolean(read(id, 8) & 1),
          start,
          ...properties,
        };
        for (let child = read(id, 12); child; child = read(child, 16)) {
          const childEnd = yield* node(child, prefix);
          end = Math.max(end, childEnd);
        }
        yield { type: kind === 4 ? "sequence-end" : "mapping-end", end };
        return end;
      } else {
        const style = scalarStyle(kind, bytes[read(id, 4)]);
        const value = scalarText(id, kind, read, text, bytes, (message) => fail(id, message));
        const end = read(id, 8);
        yield { type: "scalar", value, style, range: [read(id, 4), end], ...properties };
        return end;
      }
    }
  }
  yield { type: "stream-end" };
}
