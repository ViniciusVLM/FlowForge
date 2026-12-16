import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Nos testes consumimos o código-fonte do shared diretamente, sem exigir build prévio.
      "@flowforge/shared": fileURLToPath(new URL("./packages/shared/src/index.ts", import.meta.url)),
      "@flowforge/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@flowforge/ai": fileURLToPath(new URL("./packages/ai/src/index.ts", import.meta.url)),
      "@flowforge/observability": fileURLToPath(new URL("./packages/observability/src/index.ts", import.meta.url)),
      "@flowforge/queue": fileURLToPath(new URL("./packages/queue/src/index.ts", import.meta.url)),
      "@flowforge/db": fileURLToPath(new URL("./packages/db/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    environment: "node",
    // Testes de integração usam Redis real e filas BullMQ: precisam de mais folga.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts"],
      // No app web medimos a lógica pura (src/lib); componentes, estado e I/O do navegador ficam de fora.
      exclude: [
        "packages/*/src/index.ts",
        "apps/*/src/main.ts",
        "packages/db/src/migrate-cli.ts",
        "apps/web/src/*.{ts,tsx}",
        "apps/web/src/components/**",
        "apps/web/src/lib/{api,socket}.ts",
      ],
      thresholds: { lines: 90, functions: 90, branches: 85, statements: 90 },
    },
  },
});
