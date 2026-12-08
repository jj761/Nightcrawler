import { defineConfig } from "vitest/config";

const common = ["**/node_modules/**", "**/dist/**", "lab/otel-demo/**", "bench-data/**"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["{packages,apps,services,scripts}/**/*.test.{ts,tsx}"],
          exclude: [
            ...common,
            "**/*.lab.test.ts",
            "**/*.llm.test.ts",
            "**/*.db.test.ts",
            "apps/web/e2e/**",
          ],
        },
      },
      {
        test: {
          name: "db",
          include: ["{packages,apps,services,scripts}/**/*.db.test.ts"],
          exclude: common,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: "lab",
          include: ["{packages,apps,services,scripts}/**/*.lab.test.ts"],
          exclude: common,
          testTimeout: 15 * 60_000,
        },
      },
      {
        test: {
          name: "llm",
          include: ["{packages,apps,services,scripts}/**/*.llm.test.ts"],
          exclude: common,
          testTimeout: 30 * 60_000,
        },
      },
    ],
  },
});
