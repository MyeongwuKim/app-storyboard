import { defineConfig } from "vite";
import { storyboard } from "@app-storyboard/vite-plugin";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [storyboard(), react()],
  server: { host: "127.0.0.1" },
  cacheDir: "node_modules/.vite",
});
