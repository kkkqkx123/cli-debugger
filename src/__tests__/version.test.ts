import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { PACKAGE_VERSION } from "../version.js";

describe("PACKAGE_VERSION", () => {
  it("matches the package.json version to prevent silent drift", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    expect(pkg.version).toBe(PACKAGE_VERSION);
  });
});
