/**
 * Tests for jstat parsing
 */

import { describe, expect, it } from "vitest";
import { parseJstatGc, summarizeGcSamples } from "../jvm/jstat.js";

const WITH_TIMESTAMP = `Timestamp           S0C         S1C         S0U         S1U          EC           EU           OC           OU          MC         MU       CCSC      CCSU     YGC     YGCT     FGC    FGCT     CGC    CGCT       GCT
            3.5         0.0         0.0         0.0         0.0      13312.0       1024.0     103424.0          0.0        0.0        0.0       0.0       0.0      0     0.000     0     0.000     0     0.000     0.000
            4.5         0.0         0.0         0.0         0.0      13312.0       2048.0     103424.0          0.0        0.0        0.0       0.0       0.0      2     0.010     1     0.020     0     0.000     0.030
`;

const WITHOUT_TIMESTAMP = `    S0C         S1C         S0U         S1U          EC           EU           OC           OU          MC         MU       CCSC      CCSU     YGC     YGCT     FGC    FGCT     CGC    CGCT       GCT
        0.0         0.0         0.0         0.0      13312.0       1024.0     103424.0          0.0        0.0        0.0       0.0       0.0      0     0.000     0     0.000     0     0.000     0.000
`;

describe("parseJstatGc", () => {
  it("parses timestamped samples", () => {
    const samples = parseJstatGc(WITH_TIMESTAMP);
    expect(samples).toHaveLength(2);
    expect(samples[0]?.ec).toBe(13312);
    expect(samples[0]?.uptimeSecs).toBe(3.5);
    expect(samples[1]?.eu).toBe(2048);
  });

  it("parses samples without timestamp", () => {
    const samples = parseJstatGc(WITHOUT_TIMESTAMP);
    expect(samples).toHaveLength(1);
    expect(samples[0]?.uptimeSecs).toBeUndefined();
  });

  it("summarizes GC deltas", () => {
    const samples = parseJstatGc(WITH_TIMESTAMP);
    const stats = summarizeGcSamples(samples);
    expect(stats.totalGcCount).toBe(3);
    expect(stats.totalGcTimeMs).toBeCloseTo(30);
    expect(stats.avgMinorGcMs).toBeCloseTo(5);
    expect(stats.avgMajorGcMs).toBeCloseTo(20);
  });

  it("fails on header-only output", () => {
    expect(() => parseJstatGc("Timestamp S0C S1C\n")).toThrow();
  });
});
