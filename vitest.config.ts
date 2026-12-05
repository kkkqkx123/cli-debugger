import { defineConfig } from "vitest/config";

// Coverage gates are pinned slightly below the measured state
// (statements 67.3%, branches 54.6% as of the December 2026 sweep) so that
// regressions fail CI while the current state still passes. Raise these
// thresholds as coverage improves.
const coverageThresholds = {
  statements: 65,
  branches: 52,
  functions: 66,
  lines: 65,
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
