import {
  anchorDefinition,
  ChildSlot,
  type NodePath,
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
  sourcePosition,
  YAMLParseError,
} from "./runtime.ts";
import { scalarText } from "./scalar-text.ts";
import { flowIndicator, quote, stringifyFragment } from "./emitter.ts";
import {
  hasBreak,
  horizontal,
  normalizeBreaks,
  beforeCommentEdit,
  afterCommentEdit,
  inlineCommentEdit,
  applyEdit,
  insertEntry,
  SourceLines,
  removeEntry,
  spliceEntries,
  entryRange,
  type SourceEdit,
} from "./edits.ts";
import { readTagDirectives, resolveLegacyTag, resolveTag } from "./tags.ts";
import type { CollectionStyle, Scalar, ScalarStyle, YAMLVersion } from "./types.ts";
import { isLegacy, versionName } from "./versions.ts";

interface Properties {
  /** Anchor name without the leading `&`. */
  anchor?: string;
  /** Explicit tag after expansion of tag handles. */
  tag?: string;
}

/** Half-open byte range in the UTF-8 encoding of the source. */
type SourceRange = readonly [start: number, end: number];

/**
 * One event from `parseEvents()` or `doc.events()`. Narrow by `type` to read
 * the event-specific fields. Offsets count UTF-8 bytes and ends are exclusive.
 * A mapping emits each key followed by its value.
 */
export type ParseEvent =
  | {
      /** Boundary of the complete YAML stream. */
      type: "stream-start" | "stream-end";
    }
  | {
      /** Start of a document, before its root node. */
      type: "document-start";
      /** Whether the document starts with an explicit `---` marker. */
      explicit: boolean;
      /** Declared YAML version, or the selected version when no directive is present. */
      version: YAMLVersion;
      /** Whether a version directive is present. */
      explicitVersion: boolean;
      /** Tag handles declared in the document and their URI prefixes. */
      tagDirectives: ReadonlyMap<string, string>;
      /** Byte range of the document within the stream. */
      range: SourceRange;
    }
  | {
      /** End of the current document. */
      type: "document-end";
      /** Whether the document ends with an explicit `...` marker. */
      explicit: boolean;
    }
  | ({
      /** Start of a collection, before its children. */
      type: "sequence-start" | "mapping-start";
      /** Whether the collection uses flow delimiters. */
      flow: boolean;
      /** First byte of the collection. */
      start: number;
    } & Properties)
  | {
      /** End of a collection, after its children. */
      type: "sequence-end" | "mapping-end";
      /** Exclusive end offset of the collection. */
      end: number;
    }
  | ({
      /** A scalar before conversion to a JavaScript value. */
      type: "scalar";
      /** Text after unquoting, escape decoding and line folding. */
      value: string;
      /** Presentation used in the source. */
      style: Scalar["style"];
      /** Source byte range including any surrounding quotes. */
      range: SourceRange;
    } & Properties)
  | {
      /** An alias reference, without expanding the target. */
      type: "alias";
      /** Target anchor name without the leading `*`. */
      name: string;
      /** Source byte range of the alias. */
      range: SourceRange;
    };

type InstanceProvider = () => ReturnType<typeof createParserInstance> | null;

/** A key, a sequence index or a path from the root. An empty path selects the root. */
type DocumentPath = string | number | readonly (string | number)[];

function asPath(key: DocumentPath) {
  return typeof key === "object" ? key : [key];
}

/** A live handle to a node in an editable document. Writes update the owning document. */
export interface DocumentNode {
  /** Anchor name without `&`. Renaming also updates references. */
  get anchor(): string | undefined;
  /** Set or rename the anchor. Clear an unreferenced anchor with `null` or `undefined`. */
  set anchor(name: string | null | undefined);
  /** Target name without `*`, or `undefined` for a non-alias node. */
  get alias(): string | undefined;
  /** Replace the node with an alias or retarget an existing alias. */
  set alias(name: string);
  /** Explicit tag as written, including the leading `!`. */
  get tag(): string | undefined;
  /** Assign a tag token such as `!!str`, or remove it with `null` or `undefined`. */
  set tag(token: string | null | undefined);
  /** Direct children in source order. Mappings alternate keys and values. */
  readonly content: readonly DocumentNode[];
  /**
   * Replace, insert or remove collection entries in source order.
   * @param start - Entry index. Negative indices count from the end.
   * @param deleteCount - Number of entries to remove. Omit to remove the rest.
   * @param items - Sequence items or alternating mapping keys and values.
   * @returns Removed nodes from the pre-edit snapshot. Mappings return alternating keys and values.
   */
  splice(start: number, deleteCount?: number, ...items: unknown[]): DocumentNode[];
  /** Structural kind before alias resolution. */
  readonly kind: "mapping" | "sequence" | "scalar" | "alias";
  /** One-based source line. */
  readonly line: number;
  /** One-based source column counted in Unicode code points. */
  readonly column: number;
  /** Half-open UTF-16 offsets in the current document. nodeEnd includes trailing comments. */
  readonly range: readonly [start: number, valueEnd: number, nodeEnd: number];
  /** Look up a child by mapping key or sequence index. Missing children return `undefined`. */
  get(key: string | number): DocumentNode | undefined;
  /** Set a child value and return this node for chaining. */
  set(key: string | number, value: unknown): this;
  /** Test whether a child exists, including one whose value is `null`. */
  has(key: string | number): boolean;
  /** Remove a child and return whether it existed. */
  delete(key: string | number): boolean;
  /** Read the resolved JavaScript value or assign a replacement value. */
  value: unknown;
  /** Inline comment text after `#`, including any leading space. */
  get lineComment(): string | undefined;
  /** Set a single-line comment or remove it with `null` or `undefined`. */
  set lineComment(value: string | null | undefined);
  /** Comment lines immediately preceding the entry, without their `#` markers. */
  get headComment(): string | undefined;
  /** Set preceding comment lines or remove them with `null` or `undefined`. */
  set headComment(value: string | null | undefined);
  /** Comment lines following the entry, without their `#` markers. */
  get footComment(): string | undefined;
  /** Set following comment lines or remove them with `null` or `undefined`. */
  set footComment(value: string | null | undefined);
  /** Current scalar or collection presentation, or `undefined` for aliases. */
  get style(): ScalarStyle | CollectionStyle | undefined;
  /** Change the presentation using a style appropriate for this node's kind. */
  set style(value: ScalarStyle | CollectionStyle);
}

/**
 * A source-preserving view returned by `parseDocument()` or `parseAllDocuments()`.
 * Use a string key, a zero-based sequence index or an array of path segments.
 * An empty array selects the root.
 *
 * @example
 * ```ts
 * const doc = parseDocument("server:\n  port: 80\n");
 * const port = doc.get(["server", "port"]);
 * if (port?.value === 80) {
 *   port.value = 90;
 *   port.lineComment = " updated";
 * }
 * doc.toString(); // "server:\n  port: 90 # updated\n"
 * ```
 */
export class YAMLDocument {
  #events!: () => Generator<ParseEvent, void>;
  #lookup!: (path: NodePath) => Location;
  #version: YAMLVersion;
  #provider: InstanceProvider;
  #source!: string;
  #pending = false;
  // Record IDs and byte ranges belong to the last scan. Simple scalar edits
  // keep those IDs usable until a read needs the updated source.
  #edits = new Map<string, { edit: SourceEdit; value: unknown; style?: Scalar["style"] }>();

  #layoutEdit?: SourceEdit;
  #comments!: readonly SourceRange[];
  /** Comment ranges in document order, expressed as half-open UTF-8 byte offsets. */
  get comments(): readonly SourceRange[] {
    this.#ensureScanned();
    return this.#comments;
  }

  /** Apply pending edits and return the updated YAML, preserving untouched text. */
  toString(): string {
    this.#flush();
    return this.#source;
  }

  /** Documents are created by the document parsing functions. */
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

  #useSnapshot(other: YAMLDocument) {
    this.#pending = false;
    this.#source = other.#source;
    this.#lookup = other.#lookup;
    this.#comments = other.#comments;
    this.#events = other.#events;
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
    this.#events = () => streamEvents(root, read, bytes, readText, version);
    // Each immutable snapshot owns its index. Only record IDs up to the
    // furthest requested item are kept; values are still decoded on demand.
    let childrenById: Map<number, number[]>;
    const reader: Location["reader"] = {
      mappingKey,
      offset: scan.offsets ? createStringOffset(buffer, scan.offsets) : (pos) => pos,
      readText,
      childIds(id, through) {
        childrenById ??= new Map();
        let items = childrenById.get(id);
        if (!items) childrenById.set(id, (items = []));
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
          version,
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
      let taggedParents: number[] | undefined;
      for (const segment of path) {
        if (raw !== id) (taggedParents ??= []).push(raw);
        const kind = read(id) & 255;
        let child = read(id, 12);
        size = 0;
        let first = child;
        if (segment instanceof ChildSlot) {
          if (kind !== 4 && kind !== 5) break;
          const children = reader.childIds(id, segment.index);
          child = children[segment.index];
          first = kind === 5 ? children[segment.index - (segment.index % 2)] : child;
        } else if (kind === 4 && builtinTag(raw, read) === "omap") {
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
          ordered = { parent: id, entry: hit.item, value: hit.value, implicit: !hit.value, alias };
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
          const items = reader.childIds(id, segment);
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
        taggedParents,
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

  #readValue(loc: Location, path: NodePath) {
    if (loc.ordered?.implicit) return null;
    return materialize(
      loc.read,
      loc.bytes,
      loc.reader.readText,
      loc.docRoot,
      parseOptions(undefined, loc.version),
      loc.directives,
      path.length
        ? {
            raw: loc.ordered?.value ?? loc.raw,
            taggedParents: loc.taggedParents,
            parent: loc.parent,
            slot: path[path.length - 1] instanceof ChildSlot,
          }
        : undefined,
    );
  }

  /** Set or create a value at a key, index or path and return this document. */
  set(key: DocumentPath, value: unknown): this {
    return this.#set(asPath(key), value);
  }

  #set(path: NodePath, value: unknown): this {
    const node = this.#get(path);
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
    return this.#has(asPath(key));
  }

  #has(path: NodePath) {
    if (this.#pending || this.#layoutEdit) this.#ensureScanned();
    const first = this.#lookup(path);
    return first.id !== 0 && first.depth === path.length;
  }

  /** Return a live source node, or `undefined` for a missing path. Read `get([])?.value` for the entire document. */
  get(key: DocumentPath): DocumentNode | undefined {
    return this.#get([...asPath(key)]);
  }

  #get(path: NodePath) {
    return this.#has(path) ? YAMLDocument.#node(this, path) : undefined;
  }

  static #node(doc: YAMLDocument, path: NodePath): DocumentNode {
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
      return `${loc.id}:${before ? "headComment" : "lineComment"}`;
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
        const normalized =
          value == null ? undefined : normalizeBreaks(value.toWellFormed(), isLegacy(loc.version));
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
    function footEdit(value: string | null) {
      doc.#flush();
      const loc = current();
      const { read, parent, raw } = loc;
      if (parent && read(parent, 8) & 1) return;
      const next = parent && read(raw, 16);
      const lines = new SourceLines(loc.bytes, isLegacy(loc.version));
      const edit = afterCommentEdit(
        lines,
        doc.#comments,
        entryStart(loc),
        documentNodeRange(loc)[1],
        next ? read(next, 24) : undefined,
        value,
      );
      return value === null ? edit : protectBlockEnd(loc, lines, edit);
    }
    function readComment(before: boolean) {
      let loc = current();
      const pending = doc.#edits.get(commentKey(loc, before));
      if (pending) return typeof pending.value === "string" ? pending.value : undefined;
      doc.#flush();
      loc = current();
      return commentText(loc, commentEdit(loc, before, null));
    }
    function commentText(loc: Location, edit: SourceEdit | undefined) {
      if (!edit) return undefined;
      const [start, end] = edit.range;
      const rows = doc.#comments.filter(([hash]) => hash >= start && hash < end);
      if (rows.length)
        return rows
          .map(([hash, stop]) => new TextDecoder().decode(loc.bytes.subarray(hash + 1, stop)))
          .join("\n");
    }
    function position() {
      doc.#flush();
      const loc = current();
      const start = loc.raw === loc.id ? documentNodeRange(loc)[0] : propertyStart(loc);
      return sourcePosition(loc.bytes, start, loc.version);
    }
    function writeProperty(kind: 8 | 10, token: string | null | undefined) {
      doc.#flush();
      const loc = current();
      const edits = propertyEdits(loc, kind, token ?? null);
      if (edits.length) doc.#load(applyEdit(loc.bytes, edits), true);
    }
    const handle: DocumentNode = {
      get anchor(): string | undefined {
        return propertyToken(current(), 8);
      },
      set anchor(name: string | null | undefined) {
        writeProperty(8, name);
      },
      get tag(): string | undefined {
        return propertyToken(current(), 10);
      },
      set tag(token: string | null | undefined) {
        writeProperty(10, token);
      },
      get alias(): string | undefined {
        const { id, read, reader } = current();
        if ((read(id) & 255) === 9) {
          const target = read(id, 4);
          return reader.readText(read(target, 4), read(target, 8));
        }
      },
      set alias(name: string) {
        doc.#flush();
        const loc = current();
        validateName(name);
        if (propertyId(loc, 8) || loc.ordered)
          throw new TypeError("Cannot replace an anchored or ordered entry with an alias");
        const edit = setEdit(loc, path, new AliasReference(name))!;
        doc.#load(applyEdit(loc.bytes, [edit]), true);
      },
      splice(start, deleteCount, ...items) {
        doc.#flush();
        const loc = current();
        const kind = loc.read(loc.id) & 255;
        if (kind !== 4 && kind !== 5) throw new TypeError("splice requires a collection");
        const stride = kind === 5 ? 2 : 1;
        if (items.length % stride)
          throw new TypeError("Expected alternating mapping keys and values");
        const collection = layout(loc.id, loc.read);
        const length = collection.items.length;
        const index = Math.trunc(start) || 0;
        const at = index < 0 ? Math.max(length + index, 0) : Math.min(index, length);
        const count =
          arguments.length < 2
            ? length - at
            : Math.min(Math.max(Math.trunc(deleteCount ?? 0) || 0, 0), length - at);
        if (!count && !items.length) return [];
        const lines = new SourceLines(loc.bytes, isLegacy(loc.version));
        const { text, move } = spliceText(loc, collection, lines, items, at, count);
        const edit = spliceEntries(
          collection,
          at,
          count,
          text,
          lines,
          path.length > 0,
          doc.#comments,
          move,
        );
        if (!items.length) protectPreviousBlock(loc, collection, lines, edit);
        const safe = protectBlockEnd(loc, lines, edit);
        const removed: DocumentNode[] = [];
        if (count) {
          const original = new YAMLDocument(doc.#source, doc.#version, doc.#provider, true);
          original.#useSnapshot(doc);
          for (let i = 0; i < count * stride; i++)
            removed.push(YAMLDocument.#node(original, [...path, new ChildSlot(at * stride + i)]));
        }
        // A moved anchor can still be referenced outside the edited range.
        // Re-scan the candidate before accepting a new alias order.
        if (move) doc.#load(applyEdit(loc.bytes, [safe]), true);
        else doc.#layoutEdit = checkAliases(loc, safe);
        return removed;
      },
      get content() {
        const loc = current();
        const kind = loc.read(loc.id) & 255;
        if (kind !== 4 && kind !== 5) return Object.freeze([]);
        return Object.freeze(
          loc.reader
            .childIds(loc.id, Infinity)
            .map((_, index) => YAMLDocument.#node(doc, [...path, new ChildSlot(index)])),
        );
      },
      get kind(): DocumentNode["kind"] {
        const loc = current();
        const kind = loc.read(loc.id) & 255;
        if (kind === 4) return "sequence";
        if (kind === 5) return "mapping";
        if (kind === 9) return "alias";
        return "scalar";
      },
      get line() {
        return position().line;
      },
      get column() {
        return position().column;
      },
      get range(): DocumentNode["range"] {
        doc.#flush();
        const loc = current();
        const { offset } = loc.reader;
        const [start, end, tail] = documentNodeRange(loc);
        return [offset(start), offset(end), offset(tail)];
      },
      get(key) {
        current();
        return doc.#get([...path, key]);
      },
      set(key, value) {
        current();
        doc.#set([...path, key], value);
        return this;
      },
      has(key) {
        current();
        return doc.#has([...path, key]);
      },
      delete(key) {
        current();
        return doc.#delete([...path, key]);
      },
      get value() {
        const pending = doc.#edits.get(`${current().id}:value`);
        if (pending) return pending.value;
        doc.#ensureScanned();
        return doc.#readValue(current(), path);
      },
      set value(value: unknown) {
        let loc = current();
        if (isMappingKey(loc)) {
          doc.#flush();
          loc = current();
          if (typeof value === "string" || typeof value === "number") {
            const other = doc.#lookup([...path.slice(0, -1), value]);
            if (other.depth === path.length && other.entry !== loc.entry)
              throw new RangeError("Duplicate mapping key");
          }
          doc.#layoutEdit = setEdit(
            loc,
            path,
            value,
            typeof value === "string" && hasBreak(value) ? "double" : undefined,
          );
          return;
        }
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
      get lineComment(): string | undefined {
        return readComment(false);
      },
      set lineComment(value: string | null | undefined) {
        writeComment(false, value);
      },
      get headComment(): string | undefined {
        return readComment(true);
      },
      set headComment(value: string | null | undefined) {
        writeComment(true, value);
      },
      get footComment(): string | undefined {
        const edit = footEdit(null);
        return commentText(current(), edit);
      },
      set footComment(value: string | null | undefined) {
        const edit = footEdit(value ?? null);
        if (!edit) throw new RangeError("Flow entries have no separate trailing comment position");
        doc.#layoutEdit = edit;
      },
      get style(): ScalarStyle | CollectionStyle | undefined {
        const loc = current();
        if (loc.ordered?.implicit) return undefined;
        const pending = doc.#edits.get(`${loc.id}:value`);
        if (pending) return pending.style;
        const kind = loc.read(loc.id) & 255;
        if (kind === 4 || kind === 5) return loc.read(loc.id, 8) & 1 ? "flow" : "block";
        if ([1, 2, 3, 6].includes(kind)) return scalarStyle(kind, loc.bytes[loc.read(loc.id, 4)]);
      },
      set style(style: ScalarStyle | CollectionStyle) {
        let loc = current();
        if (style === "flow" || style === "block") {
          doc.#flush();
          loc = current();
          const kind = loc.read(loc.id) & 255;
          if (kind !== 4 && kind !== 5)
            throw new TypeError("Collection styles require a sequence or mapping");
          if (Boolean(loc.read(loc.id, 8) & 1) === (style === "flow")) return;
          doc.#layoutEdit = collectionStyleEdit(loc, style, doc.#comments);
          return;
        }
        if (batchable(loc)) {
          const pending = doc.#edits.get(`${loc.id}:value`);
          const value = pending ? pending.value : doc.#readValue(loc, path);
          if (typeof value === "string") {
            let text: string | undefined;
            if (style === "double") text = quote(value);
            else if (style === "single" && canSingleQuote(value, false)) text = singleQuote(value);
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
        const value = doc.#readValue(loc, path);
        if (typeof value !== "string" || (loc.read(loc.id) & 255) === 9)
          throw new TypeError("Scalar styles require a string");
        const edit = scalarStyleEdit(loc, style, value);
        if (edit) {
          const candidate = new YAMLDocument(
            applyEdit(loc.bytes, [edit]),
            doc.#version,
            doc.#provider,
            true,
          );
          candidate.#ensureScanned();
          if (candidate.#readValue(candidate.#lookup(path), path) !== value)
            throw new RangeError("This style cannot represent this string at the selected path");
          doc.#useSnapshot(candidate);
        }
      },
    };
    nodeSources.set(handle, () => {
      doc.#flush();
      return { loc: current(), comments: doc.#comments };
    });
    return handle;
  }

  /** Remove an entry and return whether it existed. Deleting the root sets it to null. */
  delete(key: DocumentPath): boolean {
    return this.#delete(asPath(key));
  }

  #delete(path: NodePath) {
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
    protectPreviousBlock(loc, collection, lines, edit);
    this.#layoutEdit = checkAliases(loc, edit);
    return true;
  }

  /** Iterate over a snapshot of the document's events after applying pending edits. */
  events() {
    this.#ensureScanned();
    return this.#events();
  }
}

type ReadRecord = ReturnType<typeof recordReader>;

interface Location {
  taggedParents?: number[];
  ordered?: { parent: number; entry: number; value: number; implicit: boolean; alias: boolean };
  reader: PathReader & { mappingKey: (id: number) => unknown; offset: (pos: number) => number };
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

const nodeSources = new WeakMap<
  object,
  () => { loc: Location; comments: readonly SourceRange[] }
>();

function spliceText(
  loc: Location,
  collection: ReturnType<typeof layout>,
  lines: SourceLines,
  items: unknown[],
  at: number,
  count: number,
) {
  const { flow, mapping, start } = collection;
  const indent = start - lines.start(start);
  const separator = flow ? ", " : lines.newline(start) + " ".repeat(indent);
  const dash = flow || mapping ? "" : "- ";
  const verbatim = usesVerbatimTags(loc);
  const sources = items.map((item) =>
    item && typeof item === "object" ? nodeSources.get(item)?.() : undefined,
  );
  const move = sources.some(Boolean);
  if (!mapping && !move) {
    const text = items.length
      ? dash + stringifyFragment(items, loc.version, loc.sourceText, "", verbatim, separator + dash)
      : "";
    return { text, move };
  }
  const entries: string[] = [];
  const keys = new Set<unknown>();
  function addKey(key: unknown) {
    if (key === undefined) return;
    if (keys.has(key)) throw new RangeError("Duplicate mapping key");
    keys.add(key);
  }
  if (mapping && items.length) {
    collection.items.forEach((item, index) => {
      if (index < at || index >= at + count) addKey(loc.reader.mappingKey(item.id));
    });
  }
  const fragment = (value: unknown) =>
    stringifyFragment(value, loc.version, loc.sourceText, "", verbatim);
  for (let i = 0; i < items.length; i += mapping ? 2 : 1) {
    const source = sources[i];
    if (mapping && source === undefined && !sources[i + 1]) {
      const key = items[i];
      addKey(key);
      entries.push(fragment(key) + ": " + fragment(items[i + 1]));
      continue;
    }
    if (!source) {
      if (mapping) throw new TypeError("Expected a mapping key node");
      entries.push(dash + fragment(items[i]));
      continue;
    }
    const { loc: from, comments } = source;
    const { read, parent, entry } = from;
    if (
      !parent ||
      (read(parent) & 255) !== (mapping ? 5 : 4) ||
      Boolean(read(parent, 8) & 1) !== flow
    )
      throw new TypeError("Move entries between collections of the same kind and style");
    const raw = mapping ? read(entry, 16) : entry;
    if (
      mapping &&
      (from.raw !== entry || sources[i + 1]?.loc.read !== read || sources[i + 1]?.loc.raw !== raw)
    )
      throw new TypeError("Move both nodes of the same mapping entry together");
    const item = entryLayout(entry, raw, mapping, read);
    const origin = new SourceLines(from.bytes, isLegacy(from.version));
    if (!flow && item.start - origin.start(item.start) !== indent)
      throw new RangeError("Moved block entries must have the same indentation");
    if (mapping) addKey(from.reader.mappingKey(entry));
    const range = entryRange(item, origin, comments, flow);
    const readText = from.reader.readText;
    const head =
      flow && range.start < item.start
        ? lines.newline(start) + " ".repeat(item.start - origin.start(item.start))
        : "";
    if (range.comment !== undefined) {
      entries.push(
        head +
          readText(range.start, item.end) +
          " " +
          readText(range.comment, range.end) +
          lines.newline(start) +
          " ".repeat(indent + 2),
      );
    } else {
      let text = head + readText(range.start, range.end);
      const last = i + (mapping ? 2 : 1) === items.length && at + count === collection.items.length;
      if (range.foot && !last) text += lines.newline(start);
      const tail = lastContent(item.value, read);
      if (!flow && (read(tail) & 255) === 6) {
        // The entry separator doubles as the last newline of a block scalar.
        if (range.end === from.bytes.length) {
          const boundary = protectBlockEnd({ ...from, id: item.value }, origin, {
            range: [range.end, range.end],
            text: "",
          });
          text = readText(range.start, boundary.range[0]) + boundary.text;
        } else if (
          last &&
          !lines.breakBefore(loc.bytes.length) &&
          lines.after(collection.items.at(-1)!.end) === loc.bytes.length
        ) {
          text += lines.newline(start);
        }
      }
      entries.push(text);
    }
  }
  return { text: entries.join(separator), move };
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
  return propertyStart(loc);
}

function propertyStart(loc: Location) {
  return loc.read(loc.raw, 4) - Number((loc.read(loc.raw) & 255) === 8);
}

function collectionStyleEdit(
  loc: Location,
  style: CollectionStyle,
  comments: readonly SourceRange[],
): SourceEdit {
  const { id, read, bytes, parent, reader } = loc;
  const flow = style === "flow";
  if (!flow && (!read(id, 12) || (parent && read(parent, 8) & 1)))
    throw new RangeError("Block style requires a non-empty collection outside flow syntax");

  const lines = new SourceLines(bytes, isLegacy(loc.version));
  let [start, end] = contentRange(id, read);
  const line = lines.start(start);
  const newline = lines.newline(line);
  const entry = entryStart(loc);
  const ownLine = bytes.subarray(line, start).every((b) => b === 32 || b === 9);
  const depth = parent ? entry - lines.start(entry) + 2 : 0;
  const pad = " ".repeat(ownLine && !flow ? start - line : depth);
  const continuation = newline + pad + "  ";
  let prefix = "";
  let after = end;
  while (bytes[after] === 32 || bytes[after] === 9) after++;
  const inlineComment = !lines.breakBefore(end) && comments.find(([at]) => at === after);
  const contentEnd = end;
  if (flow) {
    // Keep properties and comments on the collection header in place.
    const indicator = read(loc.raw, 24);
    if (
      parent &&
      (read(parent) & 255) === 5 &&
      indicator &&
      singleLineGap(reader.readText(indicator, start))
    ) {
      start = indicator;
      prefix = " ";
    }
    if (inlineComment) end = inlineComment[1];
    while (lines.breakBefore(end)) end -= lines.breakBefore(end);
  } else {
    // Move the collection comment before the block so it cannot merge with
    // a comment on the last item.
    if (inlineComment) {
      prefix = reader.readText(ownLine ? inlineComment[0] : end, inlineComment[1]);
      end = inlineComment[1];
    }
    if (!ownLine) while (bytes[start - 1] === 32 || bytes[start - 1] === 9) start--;
    if (!ownLine || inlineComment) prefix += newline + pad;
  }

  // Walk source records rather than resolved JS values so aliases, tags and
  // scalar spellings survive even when a collection changes delimiters.
  const notes = comments.filter(([at]) => at >= start && at < (flow ? end : contentEnd));
  let cursor = 0;
  function takeComments(before: number, separator: string) {
    let text = "";
    while (cursor < notes.length && notes[cursor][0] < before) {
      text += reader.readText(...notes[cursor++]) + separator;
    }
    return text;
  }
  function token(raw: number): string {
    const node = unwrap(raw, read);
    let props = "";
    for (let prop = raw; prop !== node; prop = read(prop, 12)) {
      const anchor = (read(prop) & 255) === 8;
      props += reader.readText(read(prop, 4) - Number(anchor), read(prop, 8)) + " ";
    }
    const kind = read(node) & 255;
    if (kind === 4 || kind === 5) {
      const close = read(node, 8) >>> 1;
      if (close) {
        const source = reader.readText(read(node, 4), close);
        if (!hasBreak(source)) return props + source;
      }
      return props + render(node, true);
    }
    const [from, to] = nodeRange(node, read);
    if (from === to) return props + (builtinTag(raw, read) === "str" ? '""' : "null");
    const source = reader.readText(from, to);
    if (kind === 6 || hasBreak(source) || (kind === 1 && hasFlowDelimiter(source))) {
      const value = scalarText(node, kind, read, reader.readText, bytes, (message) => {
        throw new YAMLParseError(message, bytes, from, loc.version);
      });
      return props + quote(value);
    }
    return props + source;
  }
  function render(node: number, inline: boolean): string {
    const map = (read(node) & 255) === 5;
    const separator = inline ? continuation : newline + pad;
    let text = inline ? (map ? "{" : "[") : "";
    for (let item = read(node, 12); item;) {
      const raw = map ? read(item, 16) : item;
      const before = takeComments(read(item, 24), separator);
      if (before && inline && !text.endsWith(continuation)) text = text.trimEnd() + continuation;
      text += before;
      if (map) {
        const key = token(item);
        text += key + (key.startsWith("*") ? " : " : ": ");
      } else if (!inline) text += "- ";
      text += token(raw);
      item = read(raw, 16);
      if (item) {
        const note = notes[cursor];
        const inlineNote =
          note &&
          note[0] < read(item, 24) &&
          !bytes.subarray(lines.start(note[0]), note[0]).every((b) => b === 32 || b === 9);
        if (inline) text += ",";
        if (inlineNote) text += " " + reader.readText(...notes[cursor++]);
        text += inline && !inlineNote ? " " : separator;
      }
    }
    if (inline) {
      const tail = takeComments(node === id ? end : nodeRange(node, read)[1], continuation);
      if (tail) text += " " + tail;
      text += map ? "}" : "]";
    }
    return text;
  }
  let text = prefix + render(id, flow);
  if (!flow) {
    const tail = takeComments(read(id, 8) >>> 1, newline + pad);
    if (tail) text += " " + tail.slice(0, -(newline + pad).length);
  }
  return { range: [start, end], text };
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
      if (
        row &&
        style === "folded" &&
        previous &&
        !horizontal(previous.charCodeAt(0)) &&
        !horizontal(row.charCodeAt(0))
      )
        body += newline;
      body += indent + row + newline;
      if (row) previous = row;
    }
    text = (style === "folded" ? ">" : "|") + "2" + chomp + suffix + newline + body;
  } else {
    if (style === "double") text = quote(value);
    else if (style === "plain" || style === "single") {
      text = foldLines(value, newline, indent);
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

function validTagToken(token: string) {
  if (!token.startsWith("!")) return false;
  let verbatim = token.startsWith("!<") && token.endsWith(">") && token.length > 3;
  let shorthand = true;
  for (let i = 1; i < token.length; i++) {
    if (!token[i].trim()) return false;
    if (flowIndicator(token.charCodeAt(i))) shorthand = false;
    if (i > 1 && i < token.length - 1 && (token[i] === "<" || token[i] === ">")) verbatim = false;
  }
  return verbatim || shorthand;
}

function singleLineGap(text: string) {
  let i = 0;
  while (horizontal(text.charCodeAt(i))) i++;
  if (text[i] === "\r") i++;
  if (text[i++] !== "\n") return false;
  while (text[i] === " ") i++;
  return i === text.length;
}

function hasFlowDelimiter(text: string) {
  for (const char of text) if (flowIndicator(char.charCodeAt(0))) return true;
  return text.endsWith(":");
}

function foldLines(text: string, newline: string, indent: string) {
  let result = "";
  let start = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", start)) {
    let end = i + 1;
    while (text[end] === "\n") end++;
    result += text.slice(start, i) + newline.repeat(end - i + 1) + indent;
    start = end;
  }
  return result + text.slice(start);
}

function control(c: number) {
  return c < 32 || (c >= 127 && c <= 159);
}

function canSingleQuote(text: string, multiline: boolean) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (multiline) {
      if (c === 9) continue;
      if (c === 10) {
        if (horizontal(text.charCodeAt(i - 1)) || horizontal(text.charCodeAt(i + 1))) return false;
        continue;
      }
      if (c >= 0xfffe) return false;
    }
    if (control(c) || c === 0x2028 || c === 0x2029) return false;
  }
  return true;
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
  if (!canSingleQuote(value, true)) return quote(value);
  if (value.includes("\n")) {
    const entry = entryStart(loc);
    const newline = lines.newline(lines.start(entry));
    const indent = " ".repeat(2 + (loc.parent ? entry - lines.start(entry) : 0));
    value = foldLines(value, newline, indent);
  }
  return singleQuote(value.toWellFormed());
}

function protectBlockEnd(loc: Location, lines: SourceLines, edit: SourceEdit): SourceEdit {
  const { id, read, bytes } = loc;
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

function protectPreviousBlock(
  loc: Location,
  collection: ReturnType<typeof layout>,
  lines: SourceLines,
  edit: SourceEdit,
) {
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
}

function usesVerbatimTags(loc: Location) {
  const { read } = loc;
  for (let directive = loc.directives; directive; directive = read(directive, 16)) {
    if (loc.reader.readText(read(directive, 4), read(directive, 8)) === "!!") {
      return true;
    }
  }
  return false;
}

function isMappingKey(loc: Location) {
  return loc.entry === loc.raw && loc.parent !== 0 && (loc.read(loc.parent) & 255) === 5;
}

class AliasReference {
  constructor(readonly name: string) {}
}

function setEdit(
  loc: Location,
  path: NodePath,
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
  const quoted =
    existing && !empty && typeof value === "string"
      ? quotedReplacement(value, pendingStyle ?? scalarStyle(kind, bytes[read(id, 4)]), loc, lines)
      : undefined;
  const keyNode = isMappingKey(loc);
  let text =
    value instanceof AliasReference
      ? "*" + value.name + (keyNode ? " " : "")
      : (quoted ??
        stringifyFragment(value, version, loc.sourceText, anchorName, usesVerbatimTags(loc)));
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
    return protectBlockEnd(loc, lines, edit);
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
  } else if (empty && loc.parent && !keyNode) {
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

function propertyId(loc: Location, kind: number) {
  for (let id = loc.raw; id !== loc.id; id = loc.read(id, 12)) {
    if ((loc.read(id) & 255) === kind) return id;
  }
  return 0;
}

function propertyToken(loc: Location, kind: number) {
  const id = propertyId(loc, kind);
  if (id) return loc.reader.readText(loc.read(id, 4), loc.read(id, 8));
}

function validateName(name: string) {
  if (!name) throw new RangeError("Invalid anchor name");
  for (const char of name) {
    if (!char.trim() || control(char.charCodeAt(0)) || flowIndicator(char.charCodeAt(0)))
      throw new RangeError("Invalid anchor name");
  }
}

function propertyEdits(loc: Location, kind: 8 | 10, token: string | null): SourceEdit[] {
  const { read, reader, id, raw, bytes } = loc;
  const type = read(id) & 255;
  if (type === 9 || loc.ordered?.implicit) throw new TypeError("This node cannot carry properties");
  const existing = propertyId(loc, kind);
  if (propertyToken(loc, kind) === (token ?? undefined)) return [];
  const edits: SourceEdit[] = [];
  if (kind === 8 && token !== null) {
    validateName(token);
    visitReferences(loc, (node, type) => {
      if (type === 8 && reader.readText(read(node, 4), read(node, 8)) === token)
        throw new RangeError("Duplicate anchor name");
      if (type === 9 && read(node, 4) === existing)
        edits.push({ range: aliasRange(node, read), text: "*" + token });
    });
    token = "&" + token;
  } else if (token !== null && !validTagToken(token)) {
    throw new RangeError("Expected an explicit YAML tag");
  }
  if (existing) {
    let start = read(existing, 4) - Number(kind === 8);
    let end = read(existing, 8);
    if (token === null) {
      const lines = new SourceLines(bytes, isLegacy(loc.version));
      if (lines.breakAt(end) || end === bytes.length) {
        if (start === lines.start(start)) end += lines.breakAt(end);
        else if (bytes[start - 1] === 32) start--;
      } else {
        while (bytes[end] === 32 || bytes[end] === 9) end++;
      }
      return [checkAliases(loc, { range: [start, end], text: "" })];
    }
    edits.unshift({ range: [start, end], text: token });
    return edits;
  }
  const start = propertyStart(loc);
  const block = (type === 4 || type === 5) && !(read(id, 8) & 1);
  if (raw === id && block) {
    const lines = new SourceLines(bytes, isLegacy(loc.version));
    if (loc.parent && !isMappingKey(loc)) {
      const at = (read(loc.parent) & 255) === 5 ? read(raw, 24) : entryStart(loc) + 1;
      if (at && lines.start(start) >= at) return [{ range: [at, at], text: " " + token }];
    }
    const indent = " ".repeat(start - lines.start(start));
    return [{ range: [start, start], text: token + lines.newline(start) + indent }];
  }
  if (raw === id && type === 1 && start === read(id, 8)) {
    const at = documentNodeRange(loc)[0];
    const prefix = bytes[at - 1] === 32 ? "" : " ";
    return [{ range: [at, at], text: prefix + token + (bytes[at] === 35 ? " " : "") }];
  }
  return [{ range: [start, start], text: token + " " }];
}

function visitReferences(loc: Location, callback: (node: number, kind: number) => void) {
  const { read } = loc;
  visit(loc.docRoot);
  function visit(id: number) {
    const kind = read(id) & 255;
    if (kind === 8 || kind === 9) callback(id, kind);
    if (kind === 8 || kind === 10) visit(read(id, 12));
    else if (kind === 4 || kind === 5) {
      for (let child = read(id, 12); child; child = read(child, 16)) visit(child);
    }
  }
}

function checkAliases(loc: Location, edit: SourceEdit, retainedAnchor = 0) {
  const [start, end] = edit.range;
  if (!loc.bytes.subarray(start, end).includes(38)) return edit;
  const { read } = loc;
  visitReferences(loc, (id, kind) => {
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
    }
  });
  return edit;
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

function entryLayout(entry: number, raw: number, mapping: boolean, read: ReadRecord) {
  const value = unwrap(raw, read);
  const [start, end] = contentRange(value, read);
  const indicator = read(entry, 24);
  const empty = start === end && (read(value) & 255) === 1;
  let emptyEnd = mapping ? read(raw, 24) || nodeRange(unwrap(entry, read), read)[1] : indicator + 1;
  if (empty) {
    for (let property = raw; property !== value; property = read(property, 12)) {
      emptyEnd = read(property, 8);
    }
  }
  const next = read(raw, 16);
  return {
    id: entry,
    value,
    start: indicator,
    end: empty ? emptyEnd : end,
    sibling: next ? read(next, 24) : undefined,
  };
}

function layout(id: number, read: ReadRecord) {
  const mapping = (read(id) & 255) === 5;
  const items = [];
  for (let entry = read(id, 12); entry;) {
    const raw = mapping ? read(entry, 16) : entry;
    items.push(entryLayout(entry, raw, mapping, read));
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

interface EventFrame {
  kind: 4 | 5;
  end: number;
  prefix: string | undefined;
  nextChild: number;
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
  const stack: EventFrame[] = [];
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
    let id = rootNode;
    let prefix: string | undefined;
    while (id !== 0) {
      let end: number;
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
        end = range[1];
      } else if (kind === 4 || kind === 5) {
        const start = read(id, 4);
        const flags = read(id, 8);
        end = Math.max(start, flags >>> 1);
        yield {
          type: kind === 4 ? "sequence-start" : "mapping-start",
          flow: Boolean(flags & 1),
          start,
          ...properties,
        };
        stack.push({ kind, end, prefix, nextChild: read(id, 12) });
      } else {
        const start = read(id, 4);
        const style = scalarStyle(kind, bytes[start]);
        const value = scalarText(id, kind, read, text, bytes, (message) => fail(id, message));
        end = read(id, 8);
        yield { type: "scalar", value, style, range: [start, end], ...properties };
      }

      // Close exhausted collections inside out. Each sibling inherits its parent's
      // YAML 1.0 tag prefix, even when the previous child declared a different one.
      id = 0;
      while (stack.length) {
        const frame = stack[stack.length - 1];
        frame.end = Math.max(frame.end, end);
        if (frame.nextChild) {
          id = frame.nextChild;
          frame.nextChild = read(id, 16);
          prefix = frame.prefix;
          break;
        }
        stack.pop();
        end = frame.end;
        yield { type: frame.kind === 4 ? "sequence-end" : "mapping-end", end };
      }
    }
    yield { type: "document-end", explicit: Boolean(read(doc, 8)) };
  }
  yield { type: "stream-end" };
}
