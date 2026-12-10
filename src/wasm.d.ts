declare module "*.wasm?module" {
  const module: WebAssembly.Module;
  export default module;
}

declare module "#platform" {
  export function getParserModule(): WebAssembly.Module;
  export const createWindowWorker: typeof import("./node-worker.ts").createWindowWorker | undefined;
}
