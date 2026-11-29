import { defineConfig } from "vitest/config";
export default defineConfig({
  // The end-to-end tests spawn many processes: on a busy Windows machine one test can take close to a minute.
  test: { include: ["test/**/*.test.ts"], testTimeout: 180_000, hookTimeout: 180_000, pool: "forks" },
});
