/**
 * Unit tests for the pure logpoint helpers (template tokenizing and message
 * rendering). No debug session, protocol client or daemon mocks are involved.
 */

import { describe, it, expect } from "vitest";
import { formatLogpointMessage, extractTemplateTokens } from "../logpoint.js";

describe("extractTemplateTokens", () => {
  it("extracts unique tokens in first-seen order", () => {
    expect(extractTemplateTokens("i={i}, j={j}, again={i}")).toEqual(["i", "j"]);
  });

  it("returns an empty list for templates without tokens", () => {
    expect(extractTemplateTokens("no tokens")).toEqual([]);
  });

  it("ignores escaped braces", () => {
    expect(extractTemplateTokens("{{literal}} {x}")).toEqual(["x"]);
  });

  it("trims whitespace inside tokens", () => {
    expect(extractTemplateTokens("a={ a }")).toEqual(["a"]);
  });
});

describe("formatLogpointMessage", () => {
  it("renders placeholders with resolved values", () => {
    expect(formatLogpointMessage("i={i}, j={j}", { i: 3, j: "x" })).toBe("i=3, j=x");
  });

  it("unescapes double braces into literal braces", () => {
    expect(formatLogpointMessage("literal {{brace}}", {})).toBe("literal {brace}");
  });

  it("keeps unknown placeholders as-is", () => {
    expect(formatLogpointMessage("unknown {k}", {})).toBe("unknown {k}");
  });

  it("stringifies objects, null and undefined values", () => {
    expect(formatLogpointMessage("o={o}", { o: { a: 1 } })).toBe('o={"a":1}');
    expect(formatLogpointMessage("n={n}, u={u}", { n: null, u: undefined })).toBe("n=null, u=undefined");
  });
});
