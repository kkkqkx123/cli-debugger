/**
 * Extended baseline benchmarks for the remaining perf hotspots.
 *
 * Covers what native-hotspots.bench.ts leaves out: large JSON parsing
 * (JFR, Node cpuprofile), HTML report rendering with and without an
 * embedded folded appendix, representative line-oriented parsers
 * (pprof top, massif, jstack) and RunStore persistence.
 *
 * Run with `npx vitest bench src/perf/__benchmarks__/extended-hotspots.bench.ts --run`.
 * Results can be saved with the benchmark reporter.
 */

import { bench, describe } from "vitest";
import { parseJfrJson } from "../parsers/jvm/jfr.js";
import {
  nodeHotSpots,
  parseNodeCpuProfile,
} from "../parsers/node/node-cpuprofile.js";
import { parsePprofTop } from "../parsers/go/pprof.js";
import { parseMassif } from "../parsers/native/massif.js";
import { parseThreadDump } from "../parsers/jvm/jstack.js";
import { renderHtmlReport } from "../output/html.js";
import { RunStore } from "../store/index.js";
import {
  generateHtmlReport,
  generateJfrJson,
  generateMassif,
  generateNodeCpuProfileJson,
  generatePprofTop,
  generateThreadDump,
} from "./fixtures.js";

const jfrJson5k = generateJfrJson({ events: 5000, seed: 0x0ddc0ffe });
const nodeCpuJson = generateNodeCpuProfileJson({
  nodes: 600,
  samples: 10000,
  seed: 0x5eed0001,
});
const nodeCpuParsed = parseNodeCpuProfile(nodeCpuJson);
const htmlTimeline1k = generateHtmlReport({ points: 1000, findings: 12 });
const htmlAppendix10k = generateHtmlReport({
  points: 1000,
  findings: 12,
  foldedLines: 10000,
});
const pprofTop200 = generatePprofTop({ rows: 200 });
const massif500 = generateMassif({ snapshots: 500 });
const threadDump200 = generateThreadDump({ threads: 200 });

let saveStore: RunStore | undefined;
async function readySaveStore(): Promise<RunStore> {
  if (saveStore === undefined) {
    const os = await import("node:os");
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "perf-bench-save-"),
    );
    saveStore = new RunStore({ rootDir: directory });
  }
  return saveStore;
}

let listStoreReady: Promise<RunStore> | undefined;
function readyListStore(): Promise<RunStore> {
  if (listStoreReady === undefined) {
    listStoreReady = (async (): Promise<RunStore> => {
      const os = await import("node:os");
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), "perf-bench-list-"),
      );
      const store = new RunStore({ rootDir: directory });
      const tinyReport = {
        target: { pid: 4242, runtime: "jvm" },
        sections: { process: { cpuPercent: 42.5 } },
      };
      for (let index = 0; index < 20; index += 1) {
        await store.save({
          report: tinyReport,
          target: { pid: 4242, runtime: "jvm", source: "pid" },
          scenario: "bench",
          tags: ["bench"],
        });
      }
      return store;
    })();
  }
  return listStoreReady;
}

const benchTuning = { time: 250, warmupTime: 50 };

describe("R4 large JSON parsing", () => {
  bench(
    "parseJfrJson 5k events",
    () => {
      parseJfrJson(jfrJson5k, { file: "bench.jfr" });
    },
    benchTuning,
  );

  bench(
    "parseNodeCpuProfile 600 nodes 10k samples",
    () => {
      parseNodeCpuProfile(nodeCpuJson);
    },
    benchTuning,
  );

  bench(
    "nodeHotSpots 10k samples",
    () => {
      nodeHotSpots(nodeCpuParsed);
    },
    benchTuning,
  );
});

describe("R5 report rendering", () => {
  bench(
    "renderHtmlReport timeline 1k",
    () => {
      renderHtmlReport(htmlTimeline1k);
    },
    benchTuning,
  );

  bench(
    "renderHtmlReport timeline 1k plus folded appendix 10k",
    () => {
      renderHtmlReport(htmlAppendix10k);
    },
    benchTuning,
  );
});

describe("R6 representative line parsers", () => {
  bench(
    "parsePprofTop 200 rows",
    () => {
      parsePprofTop(pprofTop200, { kind: "cpu", top: 200 });
    },
    benchTuning,
  );

  bench(
    "parseMassif 500 snapshots",
    () => {
      parseMassif(massif500);
    },
    benchTuning,
  );

  bench(
    "parseThreadDump 200 threads",
    () => {
      parseThreadDump(threadDump200);
    },
    benchTuning,
  );
});

describe("R7 run persistence", () => {
  bench(
    "RunStore save tiny report",
    async () => {
      const store = await readySaveStore();
      await store.save({
        report: {
          target: { pid: 4242, runtime: "jvm" },
          sections: { process: { cpuPercent: 42.5 } },
        },
        target: { pid: 4242, runtime: "jvm", source: "pid" },
        scenario: "bench",
        tags: ["bench"],
      });
    },
    benchTuning,
  );

  bench(
    "RunStore list 20 runs",
    async () => {
      const store = await readyListStore();
      await store.list();
    },
    benchTuning,
  );
});
