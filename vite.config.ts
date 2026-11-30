import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

const backendPort = process.env.SHANA_WEB_PORT ?? "7373";
const target = `http://127.0.0.1:${backendPort}`;
const proxy = {
  "/ws": { target, ws: true, changeOrigin: true, headers: { Origin: target } },
  "/healthz": { target, changeOrigin: true },
};

export default defineConfig({
  root: fileURLToPath(new URL("./src/web/client", import.meta.url)),
  base: "./",
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true, proxy },
  build: { outDir: fileURLToPath(new URL("./dist/web", import.meta.url)), emptyOutDir: true },
});
