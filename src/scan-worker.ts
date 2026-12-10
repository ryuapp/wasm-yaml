import { parentPort, workerData } from "node:worker_threads";
import type { ParserExports } from "./runtime.ts";
import type { WorkerInit, ScanRequest, WindowScan } from "./node-worker.ts";

const { module, results, status }: WorkerInit = workerData;
const parser = new WebAssembly.Instance(module).exports as ParserExports;
parentPort!.on("message", ([bytes, limit, schema, version]: ScanRequest) => {
  let result = -1;
  try {
    const size = bytes.length;
    parser.reserve(size);
    new Uint8Array(parser.memory.buffer, 0, size).set(bytes);
    parser.setPartLimit(limit, 1);
    const root = parser.parse(size, schema, version);
    const end = parser.partEnd.value;
    const length = end || size;
    if ((!limit || end) && parser.invalidCharacter() >= length) {
      const offsets = parser.indexText(length);
      const buffer = parser.memory.buffer.slice(0, offsets + ((length >>> 5) + 1) * 8);
      const scan: WindowScan = {
        bytes: new Uint8Array(buffer, 0, length),
        offsets,
        root,
        partEnd: end,
        parser: {
          memory: { buffer },
          records: { value: parser.records.value },
          tagDirectives: { value: parser.tagDirectives.value },
        },
      };
      results.postMessage(scan, [buffer]);
      result = 1;
    }
  } catch {
    // The regular scanner retries incomplete windows and reports the original location.
  } finally {
    Atomics.store(status, 0, result);
    Atomics.notify(status, 0);
  }
});
