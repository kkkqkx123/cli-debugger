import { describe, expect, it } from "vitest";
import { resolveOutputPath } from "../shared.js";

describe("resolveOutputPath", () => {
  it("prefers --output, then --output-file, then --out", () => {
    expect(resolveOutputPath({ output: "a", outputFile: "b", out: "c" })).toBe("a");
    expect(resolveOutputPath({ outputFile: "b", out: "c" })).toBe("b");
    expect(resolveOutputPath({ out: "c" })).toBe("c");
  });

  it("returns undefined when no output path is set", () => {
    expect(resolveOutputPath({})).toBeUndefined();
  });
});
