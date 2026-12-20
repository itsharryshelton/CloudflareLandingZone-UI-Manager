import { defineConfig } from "vitest/config";

// Unit tests run on Node: the logic under test is pure TypeScript, fetch and WebCrypto.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    environment: "node",
  },
});
