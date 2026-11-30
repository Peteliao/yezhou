import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { viteStaticCopy } from "vite-plugin-static-copy";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

const appVersionPlugin = (): Plugin => ({
  name: "app-version",
  configureServer(server) {
    server.middlewares.use("/version.json", (_request, response) => {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      response.end(JSON.stringify({ version }));
    });
  },
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "version.json", source: JSON.stringify({ version }) });
  },
});

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    appVersionPlugin(),
    viteStaticCopy({
      targets: [
        { src: "node_modules/pdfjs-dist/cmaps", dest: "pdfjs/cmaps", rename: { stripBase: true } },
        { src: "node_modules/pdfjs-dist/standard_fonts", dest: "pdfjs/standard_fonts", rename: { stripBase: true } },
        { src: "node_modules/pdfjs-dist/wasm", dest: "pdfjs/wasm", rename: { stripBase: true } },
        { src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm", dest: "ort", rename: { stripBase: true } },
        { src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs", dest: "ort", rename: { stripBase: true } },
        { src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm", dest: "ort", rename: { stripBase: true } },
        { src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs", dest: "ort", rename: { stripBase: true } },
      ],
    }),
  ],
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 12000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/pdfjs-dist")) return "pdf";
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) return "react";
          if (id.includes("node_modules/onnxruntime-web")) return "onnxruntime";
          if (id.includes("node_modules/web-sdk-pp-doclayoutv3")) return "layout";
          if (id.includes("node_modules/@paddleocr/paddleocr-js")) return "paddleocr";
          if (id.includes("node_modules/@techstark/opencv-js")) return "opencv";
        },
      },
    },
  },
});
