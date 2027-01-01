import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    maxConcurrency: 2,
    pool: "forks",
    poolOptions: {
      forks: {
        maxForks: 2,
        minForks: 1
      }
    }
  }
});
