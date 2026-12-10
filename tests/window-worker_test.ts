import { expect, rs, test } from "@rstest/core";
import { EventEmitter } from "node:events";
import { createWindowWorker } from "../src/node-worker.ts";
import { createWindowWorker as browserWorker } from "../src/inline.ts";

const state = rs.hoisted(() => ({ current: undefined as EventEmitter | undefined }));
rs.mock("node:worker_threads", () => {
  const { EventEmitter } = process.getBuiltinModule("events");
  return {
    MessageChannel: process.getBuiltinModule("worker_threads").MessageChannel,
    Worker: class extends EventEmitter {
      constructor() {
        super();
        state.current = this;
      }
      unref() {}
      postMessage() {}
      terminate() {
        return Promise.resolve(0);
      }
    },
  };
});
test("worker errors and timeouts leave the next scan available for a synchronous retry", () => {
  expect(browserWorker).toBeUndefined();
  const lane = createWindowWorker();
  try {
    const input = new TextEncoder().encode("a: 1");
    lane.start(input, undefined, 0, -1, 12);
    state.current!.emit("error", new Error("worker unavailable"));
    expect(lane.finish()).toBeUndefined();
    lane.start(input, undefined, 0, -1, 12);
    expect(lane.finish()).toBeUndefined();
    using _wait = rs.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    expect(lane.finish()).toBeUndefined();
  } finally {
    lane.close();
  }
});
