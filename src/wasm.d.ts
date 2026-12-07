declare module "*.wasm?module" {
  const module: WebAssembly.Module;
  export default module;
}

declare module "#wasm" {
  export function getParserModule(): WebAssembly.Module;
}
