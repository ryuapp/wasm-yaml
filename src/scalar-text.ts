const decoder = /*#__PURE__*/ new TextDecoder("utf-8", { ignoreBOM: true });

export function scalarText(
  id: number,
  tag: number,
  read: (id: number, offset?: number) => number,
  text: (start: number, end: number) => string,
  input: Uint8Array,
  error: (message: string) => never,
) {
  let start: number;
  let end: number;
  if (tag === 6) {
    start = read(id + 1, 4);
    end = read(id + 1, 8);
  } else if (read(id) >>> 8 === 14) {
    start = read(id, 12);
    if (!start) error("Invalid YAML escape");
    end = read(id, 20);
  } else {
    const quoteWidth = tag === 1 ? 0 : 1;
    return text(read(id, 4) + quoteWidth, read(id, 8) - quoteWidth);
  }
  return decoder.decode(new Uint8Array(input.buffer, input.byteOffset + start, end - start));
}
