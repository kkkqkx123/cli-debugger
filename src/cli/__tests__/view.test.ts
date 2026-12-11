import { describe, expect, it } from "vitest";
import { VIEW_PRESETS, mergeView, parseViewFlag } from "../view.js";

describe("parseViewFlag", () => {
  it("returns undefined when no preset is given", () => {
    expect(parseViewFlag(undefined)).toBeUndefined();
    expect(parseViewFlag("   ")).toBeUndefined();
  });

  it("resolves named presets", () => {
    expect(parseViewFlag("minimal")?.fields).toEqual(["thread", "location"]);
    expect(parseViewFlag("FULL")?.fields).toContain("stack");
    expect(VIEW_PRESETS["default"]).toBeDefined();
  });

  it("accepts a comma-separated field list", () => {
    expect(parseViewFlag("thread, location")?.fields).toEqual(["thread", "location"]);
  });

  it("rejects unknown presets and invalid fields", () => {
    expect(() => parseViewFlag("bogus")).toThrow("Unknown --view 'bogus'");
    expect(() => parseViewFlag("thread,bogus")).toThrow("Unknown --view");
  });
});

describe("mergeView", () => {
  it("applies priority config < preset < explicit", () => {
    const merged = mergeView(
      { stackLimit: 1, localsLimit: 10 },
      { stackLimit: 2 },
      { stackLimit: 3 },
    );
    expect(merged.stackLimit).toBe(3);
    expect(merged.localsLimit).toBe(10);
  });

  it("falls back to preset then config when explicit is absent", () => {
    expect(mergeView({ stackLimit: 1 }, { stackLimit: 2 }, {}).stackLimit).toBe(2);
    expect(mergeView({ stackLimit: 1 }, {}, {}).stackLimit).toBe(1);
  });

  it("keeps fields and filter from the highest-priority defined source", () => {
    const merged = mergeView({ fields: ["thread"], filter: "abc" }, {}, { fields: ["stack"] });
    expect(merged.fields).toEqual(["stack"]);
    expect(merged.filter).toBe("abc");
  });
});
