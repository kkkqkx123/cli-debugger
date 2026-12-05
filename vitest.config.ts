import { defineConfig } from "vitest/config";

// Coverage gates are pinned slightly below the measured baseline
// (statements 55.9%, branches 43.1% as of the initial audit) so that
// regressions fail CI while the current state still passes. Raise these
// thresholds as coverage improves.
const coverageThresholds = {
  statements: 55,
  branches: 42,
  functions: 56,
  lines: 55,
};

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "json-summary", "html"],
      thresholds: coverageThresholds,
      exclude: ["node_modules/", "dist/", "ref/", "docs/"],
    },
  },
});
