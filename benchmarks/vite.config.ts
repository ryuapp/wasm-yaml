import { defineConfig } from "vite";

export default defineConfig({
  build: {
    target: "esnext",
    minify: false,
    lib: { entry: "parse.ts", formats: ["es"], fileName: "parse" },
    rolldownOptions: { external: ["bun", "bun:jsc", "os", /^node:/] },
  },
});
