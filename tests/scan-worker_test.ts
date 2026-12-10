import { expect, rs, test } from "@rstest/core";
import type { WorkerInit, ScanRequest, WindowScan } from "../src/node-worker.ts";
const bind = rs.hoisted(() => ({
  job: undefined as ((args: ScanRequest) => void) | undefined,
  init: undefined as WorkerInit | undefined,
  read: undefined as (() => WindowScan) | undefined,
}));
rs.mock("node:worker_threads", () => {
  const { MessageChannel, receiveMessageOnPort } = process.getBuiltinModule("worker_threads");
  const { port1, port2 } = new MessageChannel();
  bind.read = () => receiveMessageOnPort(port1)!.message;
  const status = new Int32Array(new SharedArrayBuffer(4));
  const module = new WebAssembly.Module(
    process.getBuiltinModule("fs").readFileSync("src/parser.wasm"),
  );
  bind.init = { results: port2, status, module };
  return {
    workerData: bind.init,
    parentPort: {
      on(_event: string, callback: (args: ScanRequest) => void) {
        bind.job = callback;
      },
    },
  };
});
test("worker publishes complete scans and declines malformed or incomplete windows", async () => {
  await import("../src/scan-worker.ts");
  const { status } = bind.init!;
  function run(source: string, limit = 0) {
    const bytes = new TextEncoder().encode(source);
    bind.job!([bytes, limit, -1, 12]);
    return status[0];
  }
  expect(run("a: 3")).toBe(1);
  const first = bind.read!();
  expect(first.bytes.length).toBe(4);
  expect(run("a: 3", 512)).toBe(-1);
  expect(run("[a,")).toBe(-1);
  expect(run("a: x\u0001")).toBe(-1);
  expect(run("a: &m {nested: true}\nb: *m\nc: 3\n", 4)).toBe(1);
  expect(bind.read!().partEnd).toBeGreaterThan(0);
  expect(new TextDecoder().decode(first.bytes)).toBe("a: 3");
});
