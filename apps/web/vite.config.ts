import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const API_URL = process.env["FLOWFORGE_API_URL"] ?? "http://127.0.0.1:3000";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      // O editor consome o código-fonte dos pacotes: as mesmas regras de validação do servidor.
      "@flowforge/shared": fileURLToPath(new URL("../../packages/shared/src/index.ts", import.meta.url)),
      "@flowforge/core": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      // Mesma origem no navegador: sem CORS. `/api/ws` é o WebSocket de tempo real.
      "/api": {
        target: API_URL,
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
