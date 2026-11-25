import { defineConfig } from "vite";
import { storyboard } from "@app-storyboard/vite-plugin";

export default defineConfig({
  plugins: [storyboard()],
  server: { host: "127.0.0.1", hmr: false },
  cacheDir: "node_modules/.vite",
});
