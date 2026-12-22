import { parse, stringify, type CustomTag } from "wasm-yaml";

class Point {
  readonly x: number;
  readonly y: number;

  constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }
}

const customTags: CustomTag[] = [
  {
    tag: "!Point",
    collection: "map",
    resolve(data, onError) {
      const { x, y } = data instanceof Map ? Object.fromEntries(data) : data;
      if (typeof x !== "number" || typeof y !== "number")
        return onError("Expected numeric coordinates");
      return new Point(x, y);
    },
    identify: (value) => value instanceof Point,
    represent: (point: Point) => ({ x: point.x, y: point.y }),
  },
];

const point = parse("!Point { x: 10, y: 20 }", { customTags });
console.log(point instanceof Point); // true

console.log(stringify(point, { customTags }));
// !Point
// x: 10
// y: 20
