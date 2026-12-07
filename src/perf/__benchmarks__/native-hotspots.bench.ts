/**
 * S0 baseline benchmarks for the Rust native-enhancement program.
 *
 * Covers the three candidate hotspots before any native implementation:
 * R1 stack folding and parsing, R2 symbolization helpers and the
 * in-process backfill path, R3 flame conversion, diff and trend stats.
 *
 * Run with `npm run bench:perf`. The default workload spans 10k and 100k
 * folded lines; set PERF_BENCH_LARGE=1 to add a 1M-line folding case.
 * Results are recorded under docs/perf/benchmarks/.
 */

import { bench, describe } from "vitest";
import {
  parseFoldedStacks,
  parsePerfReport,
} from "../parsers/native/perf-report.js";
import { parsePerfOffCpu } from "../parsers/native/perf-offcpu.js";
import { parsePhpSpyFolded } from "../parsers/php/phpspy.js";
import { foldedToSpeedscope } from "../output/visualize.js";
import {
  countJitFrames,
  extractAddressesFromProfile,
  unknownRatioOfProfile,
} from "../analysis/native/symbols.js";
import { NativeProfiler } from "../analysis/native/index.js";
import { cpuDiff } from "../compose/cpu-diff.js";
import {
  computeTrendStats,
  computeUnifiedTrendStats,
  extractUnifiedMetrics,
  type UnifiedMetric,
} from "../gate/trend.js";
import {
  createFakeSymbolRunner,
  generateFoldedStacks,
  generateHotSpots,
  generateUnifiedReport,
  profileFromFolded,
  toPerfReportTable,
} from "./fixtures.js";

const SMALL = 10_000;
const MEDIUM = 100_000;
const LARGE = 1_000_000;
const runLarge = process.env["PERF_BENCH_LARGE"] === "1";

const smallFolded = generateFoldedStacks({ lines: SMALL, seed: 0x11111111 });
const mediumFolded = generateFoldedStacks({
  lines: MEDIUM,
  framePool: 4000,
  seed: 0x22222222,
});
const largeFolded =
  runLarge === true
    ? generateFoldedStacks({ lines: LARGE, framePool: 8000, seed: 0x33333333 })
    : [];
const addressFolded = generateFoldedStacks({
  lines: SMALL,
  addressEvery: 5,
  jitEvery: 37,
  seed: 0x44444444,
});
const reportTable = toPerfReportTable(smallFolded);
const addressProfile = profileFromFolded(addressFolded);
const extractedAddresses = extractAddressesFromProfile(addressProfile).slice(
  0,
  2000,
);
const symbolRunner = createFakeSymbolRunner(extractedAddresses, (address) => ({
  func: `resolved_${address.slice(2, 6)}`,
  file: `/src/app/worker.c:123`,
}));
const symbolProfiler = new NativeProfiler({ runner: symbolRunner });
const symbolTarget = { pid: 4242, runtime: "native", source: "pid" } as const;
const smallProfile = profileFromFolded(smallFolded);
const fiftyBaseline = generateHotSpots(50);
const fiftyCurrent = generateHotSpots(50).map((entry, index) => ({
  symbol: entry.symbol,
  percentage: entry.percentage + (index % 2 === 0 ? 2.5 : -1.5),
}));
const stressBaseline = generateHotSpots(2000);
const stressCurrent = generateHotSpots(2000).map((entry, index) => ({
  symbol: entry.symbol,
  percentage: entry.percentage + (index % 3 === 0 ? 3 : -2),
}));
const trendValues = Array.from({ length: 1000 }, (_, index) =>
  index % 11 === 0 ? undefined : 100 + index * 0.5,
);
const unifiedMetrics: UnifiedMetric[] = Array.from(
  { length: 1000 },
  (_, index) => ({
    name: "cpu",
    value: index % 13 === 0 ? undefined : 20 + index * 0.1,
    unit: "%",
    source: "process",
    status: index % 13 === 0 ? "missing" : "ok",
  }),
);
const unifiedReport = generateUnifiedReport(120);

const benchTuning = { time: 250, warmupTime: 50 };

describe("R1 stack folding and parsing", () => {
  bench(
    "parseFoldedStacks 10k",
    () => {
      parseFoldedStacks(smallFolded.join("\n"));
    },
    benchTuning,
  );

  bench(
    "parseFoldedStacks 100k",
    () => {
      parseFoldedStacks(mediumFolded.join("\n"));
    },
    benchTuning,
  );

  bench(
    "parsePerfReport folded 10k",
    () => {
      parsePerfReport(smallFolded.join("\n"));
    },
    benchTuning,
  );

  bench(
    "parsePerfReport stdio table 10k",
    () => {
      parsePerfReport(reportTable);
    },
    benchTuning,
  );

  bench(
    "parsePerfOffCpu 10k",
    () => {
      parsePerfOffCpu(smallFolded.join("\n"));
    },
    benchTuning,
  );

  bench(
    "parsePhpSpyFolded 10k",
    () => {
      parsePhpSpyFolded(smallFolded);
    },
    benchTuning,
  );

  bench(
    "foldedToSpeedscope 10k",
    () => {
      foldedToSpeedscope(smallFolded);
    },
    benchTuning,
  );

  bench(
    "foldedToSpeedscope 100k",
    () => {
      foldedToSpeedscope(mediumFolded);
    },
    benchTuning,
  );

  if (runLarge === true) {
    bench(
      "parseFoldedStacks 1M",
      () => {
        parseFoldedStacks(largeFolded.join("\n"));
      },
      benchTuning,
    );
  }
});

describe("R2 symbolization helpers and backfill", () => {
  bench(
    "extractAddressesFromProfile 10k",
    () => {
      extractAddressesFromProfile(addressProfile);
    },
    benchTuning,
  );

  bench(
    "unknownRatioOfProfile 10k",
    () => {
      unknownRatioOfProfile(addressProfile);
    },
    benchTuning,
  );

  bench(
    "countJitFrames 10k",
    () => {
      countJitFrames(addressFolded);
    },
    benchTuning,
  );

  bench(
    "symbolizeProfile backfill 2k addresses",
    async () => {
      await symbolProfiler.symbolizeProfile(addressProfile, symbolTarget, {
        binary: process.execPath,
      });
    },
    benchTuning,
  );
});

describe("R3 flame aggregation, diff and trend", () => {
  bench(
    "cpuDiff 50 hotspots",
    () => {
      cpuDiff(
        {
          tool: "perf",
          durationMs: 5000,
          sampleCount: smallProfile.sampleCount,
          foldedStacks: [],
          hotSpots: fiftyBaseline,
        },
        {
          tool: "perf",
          durationMs: 5000,
          sampleCount: smallProfile.sampleCount,
          foldedStacks: [],
          hotSpots: fiftyCurrent,
        },
      );
    },
    benchTuning,
  );

  bench(
    "cpuDiff 2000 hotspots",
    () => {
      cpuDiff(
        {
          tool: "perf",
          durationMs: 5000,
          sampleCount: smallProfile.sampleCount,
          foldedStacks: [],
          hotSpots: stressBaseline,
        },
        {
          tool: "perf",
          durationMs: 5000,
          sampleCount: smallProfile.sampleCount,
          foldedStacks: [],
          hotSpots: stressCurrent,
        },
      );
    },
    benchTuning,
  );

  bench(
    "computeTrendStats 1000 points",
    () => {
      computeTrendStats(trendValues);
    },
    benchTuning,
  );

  bench(
    "computeUnifiedTrendStats 1000 metrics",
    () => {
      computeUnifiedTrendStats(unifiedMetrics);
    },
    benchTuning,
  );

  bench(
    "extractUnifiedMetrics single report",
    () => {
      extractUnifiedMetrics(unifiedReport);
    },
    benchTuning,
  );
});
