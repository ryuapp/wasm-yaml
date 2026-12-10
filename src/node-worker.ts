import {
  Worker,
  MessageChannel,
  receiveMessageOnPort,
  type MessagePort,
} from "node:worker_threads";
import { getParserModule } from "./inline.ts";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

export { getParserModule };

export interface WindowScan {
  bytes: Uint8Array<ArrayBuffer>;
  offsets: number;
  root: number;
  partEnd: number;
  parser: {
    memory: { buffer: ArrayBuffer };
    records: { value: number };
    tagDirectives: { value: number };
  };
}
export interface WindowWorker {
  start(
    source: Uint8Array,
    header: Uint8Array | undefined,
    limit: number,
    schema: number,
    version: number,
  ): void;
  finish(): WindowScan | undefined;
  close(): void;
}
export interface WorkerInit {
  results: MessagePort;
  module: WebAssembly.Module;
  status: Int32Array<SharedArrayBuffer>;
}

export type ScanRequest = [
  bytes: Uint8Array<ArrayBuffer>,
  limit: number,
  schema: number,
  version: number,
];

const dir = dirname(createRequire(import.meta.url).resolve("wasm-yaml"));
function terminate(worker: Worker) {
  void worker.terminate();
}
const abandoned = new FinalizationRegistry<Worker>(terminate);
function observeFailure(worker: Worker, status: Int32Array<SharedArrayBuffer>) {
  worker.once("error", () => {
    Atomics.store(status, 0, -2);
    Atomics.notify(status, 0);
  });
}

export function createWindowWorker(): WindowWorker {
  const { port1: results, port2 } = new MessageChannel();
  const status = new Int32Array(new SharedArrayBuffer(4));
  const workerData: WorkerInit = { results: port2, status, module: getParserModule() };
  const worker = new Worker(join(dir, "scan-worker.js"), {
    workerData,
    transferList: [port2],
    execArgv: [],
  });
  observeFailure(worker, status);
  worker.unref();
  const lane: WindowWorker = {
    start(source, header, limit, schema, version) {
      if (Atomics.load(status, 0) === -2) return;
      const prefix = header?.length ?? 0;
      const size = prefix + source.length;
      const bytes = new Uint8Array(size);
      if (header) bytes.set(header);
      bytes.set(source, prefix);
      Atomics.store(status, 0, 0);
      worker.postMessage([bytes, limit, schema, version], [bytes.buffer]);
    },
    finish() {
      if (Atomics.wait(status, 0, 0, 30000) === "timed-out") {
        terminate(worker);
        Atomics.store(status, 0, -2);
        return undefined;
      }
      if (Atomics.load(status, 0) < 0) return undefined;
      // The worker queues the transferred snapshot before waking this thread.
      const reply = receiveMessageOnPort(results)!;
      const scan: WindowScan = reply.message;
      return scan;
    },
    close() {
      results.close();
      abandoned.unregister(lane);
      terminate(worker);
    },
  };
  abandoned.register(lane, worker, lane);
  return lane;
}
