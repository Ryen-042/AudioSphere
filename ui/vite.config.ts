import { defineConfig } from "vite";

// Relative base: the built UI is served from whatever folder the app ships in.
export default defineConfig({
  base: "./",
  build: { outDir: "dist", target: "es2022" },
});
