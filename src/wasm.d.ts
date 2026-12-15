declare module "#platform" {
  export const parserModule: WebAssembly.Module;
  export const createWindowWorker: typeof import("./node-worker.ts").createWindowWorker | undefined;
}
