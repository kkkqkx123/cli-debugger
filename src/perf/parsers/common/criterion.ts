/**
 * criterion estimates parser
 *
 * criterion writes one estimates.json per benchmark under
 * target/criterion/<group>/<bench>/new/. Mean and median point estimates
 * are nanoseconds; they map to CallProfile milliseconds.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CallProfile } from "../../types/index.js";

/** Subset of criterion estimates.json used here */
export interface CriterionEstimates {
  mean?: { point_estimate?: number };
  median?: { point_estimate?: number };
  throughput?: { Bytes?: number; Elements?: number };
}

/** One parsed criterion benchmark */
export interface CriterionBenchmark {
  function: string;
  meanNs: number;
  medianNs: number;
  throughput?: number;
}

/** Parse one estimates.json document */
export function parseCriterionEstimate(
  input: string | CriterionEstimates,
  name: string,
): CriterionBenchmark {
  let document: CriterionEstimates;
  if (typeof input === "string") {
    try {
      document = JSON.parse(input) as CriterionEstimates;
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        `Failed to parse criterion estimates for '${name}'`,
        ["Run cargo bench with criterion and check target/criterion."],
        { cause: error },
      );
    }
  } else {
    document = input;
  }
  const meanNs = document.mean?.point_estimate;
  const medianNs = document.median?.point_estimate;
  if (meanNs === undefined && medianNs === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `criterion estimates for '${name}' have no point estimates`,
      ["Check that the benchmark completed successfully."],
    );
  }
  const throughput =
    document.throughput?.Bytes ?? document.throughput?.Elements;
  return {
    function: name,
    meanNs: meanNs ?? medianNs ?? 0,
    medianNs: medianNs ?? meanNs ?? 0,
    ...(throughput === undefined ? {} : { throughput }),
  };
}

/** Convert parsed benchmarks into a CallProfile */
export function parseCriterionBenchmarks(
  entries: Array<{ name: string; input: string | CriterionEstimates }>,
): CallProfile {
  const benchmarks = entries.map((entry) =>
    parseCriterionEstimate(entry.input, entry.name),
  );
  if (benchmarks.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "No criterion benchmarks were found",
      ["Run cargo bench with criterion enabled."],
    );
  }
  const functions = benchmarks
    .map((benchmark) => ({
      function: benchmark.function,
      inclusiveMs: benchmark.meanNs / 1_000_000,
      selfMs: benchmark.medianNs / 1_000_000,
      calls: benchmark.throughput ?? 0,
    }))
    .sort((a, b) => b.inclusiveMs - a.inclusiveMs)
    .slice(0, 100);
  return { tool: "criterion", functions };
}
