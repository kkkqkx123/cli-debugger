/**
 * Tests for jmap -histo parsing
 */

import { describe, expect, it } from "vitest";
import { parseHisto } from "../jvm/jmap-histo.js";

const JDK21_HISTO = ` num     #instances         #bytes  class name (module)
-------------------------------------------------------
   1:          8077         353384  [B (java.base@21.0.13.1)
   2:          7996         191904  java.lang.String (java.base@21.0.13.1)
   3:          1506         186296  java.lang.Class (java.base@21.0.13.1)
Total         17612         731584
`;

const JDK8_HISTO = ` num     #instances         #bytes  class name
-------------------------------------------------------
   1:          5000         200000  [B
   2:          4000         100000  java.lang.String
`;

describe("parseHisto", () => {
  it("parses JDK 21 histogram with module suffixes", () => {
    const result = parseHisto(JDK21_HISTO);
    expect(result.rows).toHaveLength(3);
    expect(result.rows[0]).toMatchObject({
      className: "[B (java.base@21.0.13.1)",
      instances: 8077,
      bytes: 353384,
    });
    expect(result.totalBytes).toBe(731584);
    expect(result.totalInstances).toBe(17612);
  });

  it("parses JDK 8 histogram without modules and sums totals", () => {
    const result = parseHisto(JDK8_HISTO);
    expect(result.rows).toHaveLength(2);
    expect(result.totalBytes).toBe(300000);
    expect(result.totalInstances).toBe(9000);
  });

  it("supports top-N truncation", () => {
    const result = parseHisto(JDK21_HISTO, { top: 2 });
    expect(result.rows).toHaveLength(2);
    // Totals still reflect the explicit Total line
    expect(result.totalBytes).toBe(731584);
  });

  it("skips the jcmd pid prefix line", () => {
    const output = `1234:\n${JDK8_HISTO}`;
    const result = parseHisto(output);
    expect(result.rows).toHaveLength(2);
  });

  it("fails on empty output", () => {
    expect(() => parseHisto("")).toThrow();
  });
});
