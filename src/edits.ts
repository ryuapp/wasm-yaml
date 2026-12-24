import { needsExplicitKey } from "./emitter.ts";

export interface SourceEdit {
  /** Half-open byte offsets in the UTF-8 encoding of the source text. */
  range: readonly [start: number, end: number];
  text: string;
}

const decoder = /*#__PURE__*/ new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function applyEdit(bytes: Uint8Array, edits: readonly SourceEdit[]): string {
  let cursor = 0;
  let result = "";
  for (const {
    range: [start, end],
    text,
  } of edits) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < cursor ||
      end < start ||
      end > bytes.length ||
      (bytes[start] & 192) === 128 ||
      (bytes[end] & 192) === 128
    )
      throw new RangeError("Invalid UTF-8 edit range");
    result += decoder.decode(bytes.subarray(cursor, start)) + text.toWellFormed();
    cursor = end;
  }
  return result + decoder.decode(bytes.subarray(cursor));
}

interface Collection {
  mapping: boolean;
  flow: boolean;
  start: number;
  close: number;
  items: { id: number; start: number; end: number; sibling: number | undefined }[];
}

export class SourceLines {
  constructor(
    readonly bytes: Uint8Array,
    readonly legacy: boolean,
  ) {}

  breakAt(at: number): number {
    const b = this.bytes;
    if (b[at] === 13) return b[at + 1] === 10 ? 2 : 1;
    if (b[at] === 10) return 1;
    if (this.legacy) {
      if (b[at] === 194 && b[at + 1] === 133) return 2;
      if (b[at] === 226 && b[at + 1] === 128 && (b[at + 2] === 168 || b[at + 2] === 169)) return 3;
    }
    return 0;
  }

  breakBefore(at: number): number {
    for (let length = 3; length > 0; length--) {
      if (at >= length && this.breakAt(at - length) === length) return length;
    }
    return 0;
  }

  start(at: number) {
    while (at && !this.breakBefore(at)) at--;
    const b = this.bytes;
    return !at && b[0] === 239 && b[1] === 187 && b[2] === 191 ? 3 : at;
  }

  after(end: number) {
    if (this.breakBefore(end)) return end;
    while (end < this.bytes.length && !this.breakAt(end)) end++;
    return end + this.breakAt(end);
  }

  // Empty lines immediately following a keep-chomp block belong to its value.
  // When an edit exposes new lines to that block, include them in the edit.
  afterBlankLines(start: number) {
    let at = start;
    while (at < this.bytes.length) {
      while (horizontal(this.bytes[at])) at++;
      if (at === this.bytes.length) return at;
      const width = this.breakAt(at);
      if (!width) break;
      at += width;
      start = at;
    }
    return start;
  }

  newline(at: number) {
    const previous = this.breakBefore(at);
    if (previous) return decoder.decode(this.bytes.subarray(at - previous, at));
    const first = this.bytes.findIndex((_, i) => Boolean(this.breakAt(i)));
    return first < 0
      ? "\n"
      : decoder.decode(this.bytes.subarray(first, first + this.breakAt(first)));
  }
}

export function normalizeBreaks(text: string, legacy: boolean) {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  return legacy
    ? normalized.replaceAll("\u0085", "\n").replaceAll("\u2028", "\n").replaceAll("\u2029", "\n")
    : normalized;
}

export function hasBreak(text: string, legacy = false) {
  return (
    text.includes("\n") ||
    text.includes("\r") ||
    (legacy && (text.includes("\u0085") || text.includes("\u2028") || text.includes("\u2029")))
  );
}

export function horizontal(byte: number) {
  return byte === 32 || byte === 9;
}

function comma(lines: SourceLines, start: number, limit: number) {
  const { bytes } = lines;
  for (let i = start; i < limit; i++) {
    if (bytes[i] === 44) return i;
    if (bytes[i] === 35) while (i < limit && !lines.breakAt(i)) i++;
  }
  return -1;
}

export function insertEntry(
  collection: Collection,
  value: string,
  lines: SourceLines,
  key?: string,
  completeEntry = false,
): SourceEdit {
  const { bytes } = lines;
  const { mapping, flow, items, start, close } = collection;
  const last = items.at(-1);
  if (flow) {
    if (key !== undefined) value = key + ": " + value;
    // A single implicit pair inside a flow sequence has no braces.
    if (close < 0 && last)
      return {
        range: [start, last.end],
        text: "{" + decoder.decode(bytes.subarray(start, last.end)) + ", " + value + "}",
      };
    const separator = last && comma(lines, last.end, close) < 0 ? ", " : "";
    return { range: [close, close], text: separator + value };
  }
  const end = lines.after(last!.end);
  const newline = lines.newline(end);
  const indent = " ".repeat(start - lines.start(start));
  if (key !== undefined) {
    value = (needsExplicitKey(key) ? "? " + key + newline + indent : key) + ": " + value;
  }
  const terminated = lines.breakBefore(end);
  const text =
    (terminated ? "" : newline) +
    indent +
    (mapping || completeEntry ? "" : "- ") +
    value +
    (terminated ? newline : "");
  return { range: [end, end], text };
}

// Include the contiguous head comment and the inline comment of this entry.
export function entryRange(
  item: Collection["items"][number],
  lines: SourceLines,
  comments: readonly CommentRange[],
  flow: boolean,
) {
  const line = lines.start(item.start);
  const prefix = lines.bytes.subarray(line, item.start);
  const before = prefix.every(horizontal)
    ? precedingComments(lines, comments, line, decoder.decode(prefix))
    : line;
  const start = before + prefix.length;
  if (flow) {
    const { bytes } = lines;
    let at = item.end;
    while (horizontal(bytes[at])) at++;
    const comma = bytes[at] === 44;
    if (comma) at++;
    while (horizontal(bytes[at])) at++;
    const note = comments.find(([hash]) => hash === at);
    if (note) return { start, end: note[1], comma, comment: at };
    return { start, end: item.end, comma: false };
  }
  const [after, end] = afterCommentEdit(
    lines,
    comments,
    item.start,
    item.end,
    item.sibling,
    null,
  ).range;
  return { start, end: end - lines.breakBefore(end), comma: false, foot: end > after };
}

export function spliceEntries(
  collection: Collection,
  start: number,
  count: number,
  text: string,
  lines: SourceLines,
  nested: boolean,
  comments: readonly CommentRange[],
  move: boolean,
): SourceEdit {
  const { items, flow } = collection;
  const first = items[start];
  if (!first) return insertEntry(collection, text, lines, undefined, true);
  if (!count) {
    const { start: at } = entryRange(first, lines, comments, flow);
    if (flow) return { range: [at, at], text: text + ", " };
    const indent = " ".repeat(collection.start - lines.start(collection.start));
    return { range: [at, at], text: text + lines.newline(at) + indent };
  }
  const last = items[start + count - 1];
  if (text) {
    if (move) {
      const from = entryRange(first, lines, comments, flow);
      const to = entryRange(last, lines, comments, flow);
      return { range: [from.start, to.end], text: text + (to.comma ? "," : "") };
    }
    let end = last.end;
    while (lines.breakBefore(end)) end -= lines.breakBefore(end);
    return { range: [first.start, end], text };
  }
  // Treat the deleted span as one entry for separator and comment handling.
  const merged = { ...first, end: last.end };
  const remaining = [...items.slice(0, start), merged, ...items.slice(start + count)];
  return removeEntry({ ...collection, items: remaining }, first.id, lines, nested, comments);
}

export function removeEntry(
  collection: Collection,
  id: number,
  lines: SourceLines,
  nested: boolean,
  comments: readonly CommentRange[],
): SourceEdit {
  const { bytes } = lines;
  const { mapping, flow, items, close } = collection;
  const index = items.findIndex((item) => item.id === id);
  const item = items[index];
  let { start, end } = item;
  const line = lines.start(start);
  const indent = bytes.subarray(line, start);
  const ownLine = indent.every(horizontal);
  const leading = ownLine
    ? precedingComments(lines, comments, line, decoder.decode(indent))
    : start;
  if (flow) {
    if (close < 0) return { range: [start, end], text: "{}" };
    const next = items[index + 1];
    const following = comma(lines, end, next?.start ?? close);
    if (following >= 0) {
      end = following + 1;
      while (horizontal(bytes[end])) end++;
    } else if (index > 0) {
      let before = start;
      while (horizontal(bytes[before - 1])) before--;
      if (bytes[before - 1] === 44) start = before - 1;
    }
    let hash = end;
    while (horizontal(bytes[hash])) hash++;
    const inline = comments.find(([at]) => at === hash);
    if (inline) end = inline[1];
    if (ownLine && start === item.start) {
      start = leading;
      if (lines.breakAt(end)) end += lines.breakAt(end);
      else return { range: [start, end], text: decoder.decode(indent) };
    }
    return { range: [start, end], text: "" };
  }
  if (items.length === 1) {
    // An indentless sequence is valid after a mapping key, but its flow
    // replacement needs indentation to remain that key's value.
    const pad = !mapping && nested && ownLine ? "  " : "";
    end = lines.after(end);
    while (end > start && lines.breakBefore(end)) end -= lines.breakBefore(end);
    return {
      range: [leading, end],
      text: (ownLine ? decoder.decode(indent) : "") + pad + (mapping ? "{}" : "[]"),
    };
  }
  end = lines.after(end);
  if (ownLine) start = leading;
  else while (end > start && lines.breakBefore(end)) end -= lines.breakBefore(end);
  return { range: [start, end], text: "" };
}

type CommentRange = readonly [number, number];

function commentText(text: string) {
  return "#" + text;
}

function precedingComments(
  lines: SourceLines,
  comments: readonly CommentRange[],
  line: number,
  indent: string,
) {
  let start = line;
  for (let i = comments.length - 1; i >= 0; i--) {
    const [hash, stop] = comments[i];
    if (hash >= start) continue;
    const prev = lines.start(hash);
    if (
      stop + lines.breakAt(stop) !== start ||
      decoder.decode(lines.bytes.subarray(prev, hash)) !== indent
    )
      break;
    start = prev;
  }
  return start;
}

export function beforeCommentEdit(
  lines: SourceLines,
  comments: readonly CommentRange[],
  entry: number,
  value: string | null,
): SourceEdit {
  const line = lines.start(entry);
  const prefix = lines.bytes.subarray(line, entry);
  const ownLine = prefix.every(horizontal);
  const indent = ownLine ? decoder.decode(prefix) : " ".repeat(entry - line);
  const newline = lines.newline(line);
  const end = ownLine ? line : entry;
  const start = ownLine ? precedingComments(lines, comments, line, indent) : entry;
  let text = "";
  if (value !== null) {
    const rows = normalizeBreaks(value, lines.legacy).split("\n");
    text = rows.map((row) => indent + commentText(row) + newline).join("");
    if (!ownLine) text = newline + text + indent;
  }
  return { range: [start, end], text };
}

export function afterCommentEdit(
  lines: SourceLines,
  comments: readonly CommentRange[],
  entry: number,
  end: number,
  sibling: number | undefined,
  value: string | null,
): SourceEdit {
  const { bytes } = lines;
  const indent = " ".repeat(entry - lines.start(entry));
  const start = lines.after(end);
  let stop = start;
  for (const [hash, last] of comments) {
    if (hash < start) continue;
    if (hash !== stop + indent.length || lines.start(hash) !== stop) break;
    stop = lines.after(last);
  }
  // A contiguous comment immediately above a sibling belongs to that sibling.
  if (sibling !== undefined && stop === lines.start(sibling)) stop = start;
  if (value === null) return { range: [start, stop], text: "" };
  const newline = lines.newline(start);
  const rows = normalizeBreaks(value, lines.legacy).split("\n");
  let text = rows.map((row) => indent + commentText(row)).join(newline);
  if (!lines.breakBefore(start)) text = newline + text;
  if (stop < bytes.length || lines.breakBefore(stop)) text += newline;
  if (stop < bytes.length && !lines.breakAt(stop)) text += newline;
  return { range: [start, stop], text };
}

export function inlineCommentEdit(
  lines: SourceLines,
  comments: readonly CommentRange[],
  at: number,
  value: string | null,
  blockCollection: boolean,
): SourceEdit {
  const { bytes } = lines;
  if (value !== null && hasBreak(value, lines.legacy))
    throw new TypeError("An inline comment must fit on one line");
  let end = at;
  while (horizontal(bytes[end])) end++;
  let hash = end;
  if (bytes[hash] === 44) {
    hash++;
    while (horizontal(bytes[hash])) hash++;
  }
  const old = comments.find(([start]) => start === hash);
  if (old) {
    let start = hash;
    if (value === null) while (start > at && horizontal(bytes[start - 1])) start--;
    return { range: [start, old[1]], text: value === null ? "" : commentText(value) };
  }
  let text = "";
  if (value !== null) {
    text = " " + commentText(value);
    if (end < bytes.length && !lines.breakAt(end)) {
      const line = lines.start(at);
      let first = line;
      while (horizontal(bytes[first])) first++;
      // The first compact entry moves to a new line. Its siblings stay in
      // place, so keep its column, including the existing whitespace after at.
      const indent = blockCollection ? at - line : first - line + 2;
      text += lines.newline(line) + " ".repeat(indent);
    }
  }
  return { range: [at, at], text };
}
