/**
 * Tests for HeapAnalyzer, ThreadDumper and GcMonitor with mocked JDK tools
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { GcMonitor } from "../gc.js";
import { HeapAnalyzer } from "../heap.js";
import { ThreadDumper } from "../threads.js";
import { PerfError } from "../../errors.js";
import type { PerfTarget } from "../../types/index.js";

const target: PerfTarget = {
  pid: 4242,
  runtime: "jvm",
  source: "pid",
  jdkHome: "/usr/lib/jvm/java-21-openjdk",
};

const HEAP_INFO = `4242:
 garbage-first heap   total 118784K, used 2364K [0x0, 0x1)
  region size 1024K, 2 young (2048K), 0 survivors (0K)
 Metaspace       used 173K, committed 384K, reserved 1114112K
`;

const VM_FLAGS =
  "4242:\n-XX:InitialHeapSize=119537664 -XX:MaxHeapSize=1904214016 -XX:+UseG1GC -XX:ConcGCThreads=1 ";

const VM_VERSION = "4242:\nOpenJDK 64-Bit Server VM version 21.0.13.1+2\n";

const JSTAT_SINGLE = `    S0C         S1C         S0U         S1U          EC           EU           OC           OU          MC         MU       CCSC      CCSU     YGC     YGCT     FGC    FGCT     CGC    CGCT       GCT
        0.0         0.0         0.0         0.0      13312.0       1024.0     103424.0          0.0        0.0        0.0       0.0       0.0      0     0.000     0     0.000     0     0.000     0.000
`;

const HISTO = ` num     #instances         #bytes  class name (module)
-------------------------------------------------------
   1:          100          1000  [B (java.base@21)
   2:           50           500  java.lang.String (java.base@21)
`;

const JSTACK = `"main" #1 prio=5 tid=0x001 nid=101 waiting on condition
   java.lang.Thread.State: TIMED_WAITING (sleeping)
\tat java.lang.Thread.sleep(Native Method)
`;

vi.mock("../../tools/jdk.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tools/jdk.js")>();
  return {
    ...actual,
    runJdkTool: vi.fn(),
  };
});

const { runJdkTool } = (await import("../../tools/jdk.js")) as unknown as {
  runJdkTool: ReturnType<typeof vi.fn>;
};

function commandResult(stdout: string): {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
} {
  return { exitCode: 0, stdout, stderr: "", durationMs: 1 };
}

describe("JDK analyzers", () => {
  beforeEach(() => {
    vi.mocked(runJdkTool).mockReset();
  });

  it("HeapAnalyzer.summary combines jcmd and jstat", async () => {
    vi.mocked(runJdkTool).mockImplementation(
      async (tool: string, _target: PerfTarget, args: string[]) => {
        if (tool === "jcmd" && args[1] === "GC.heap_info") {
          return commandResult(HEAP_INFO);
        }
        if (tool === "jcmd" && args[1] === "VM.flags") {
          return commandResult(VM_FLAGS);
        }
        if (tool === "jcmd" && args[1] === "VM.version") {
          return commandResult(VM_VERSION);
        }
        return commandResult(JSTAT_SINGLE);
      },
    );
    const analyzer = new HeapAnalyzer({ config: {} });
    const summary = await analyzer.summary(target);
    expect(summary.vmVersion).toContain("OpenJDK");
    expect(summary.heapUsage.used).toBe(2364 * 1024);
    expect(summary.generations.map((entry) => entry.name)).toEqual([
      "Eden",
      "Old",
      "Survivor",
    ]);
  });

  it("HeapAnalyzer.histogram rejects live without allowDestructive", async () => {
    const analyzer = new HeapAnalyzer({ config: { allowDestructive: false } });
    await expect(
      analyzer.histogram(target, { live: true }),
    ).rejects.toBeInstanceOf(PerfError);
    expect(runJdkTool).not.toHaveBeenCalled();
  });

  it("HeapAnalyzer.histogram parses rows and top", async () => {
    vi.mocked(runJdkTool).mockResolvedValue(commandResult(HISTO));
    const analyzer = new HeapAnalyzer({ config: {} });
    const result = await analyzer.histogram(target, { top: 1 });
    expect(result.rows).toHaveLength(1);
    expect(result.totalBytes).toBe(1500);
  });

  it("HeapAnalyzer.dump requires allowDestructive", async () => {
    const analyzer = new HeapAnalyzer({ config: { allowDestructive: false } });
    await expect(analyzer.dump(target)).rejects.toBeInstanceOf(PerfError);
  });

  it("ThreadDumper.dump parses jstack output", async () => {
    vi.mocked(runJdkTool).mockResolvedValue(commandResult(JSTACK));
    const dumper = new ThreadDumper({ config: {} });
    const dump = await dumper.dump(target);
    expect(dump.threads).toHaveLength(1);
    expect(dump.threads[0]?.state).toBe("TIMED_WAITING");
  });

  it("ThreadDumper rejects non-JVM targets", async () => {
    const dumper = new ThreadDumper({ config: {} });
    await expect(
      dumper.dump({ pid: 1, runtime: "go", source: "pid" }),
    ).rejects.toBeInstanceOf(PerfError);
  });

  it("GcMonitor.sampleOnce parses one row", async () => {
    vi.mocked(runJdkTool).mockResolvedValue(commandResult(JSTAT_SINGLE));
    const monitor = new GcMonitor({ config: {} });
    const sample = await monitor.sampleOnce(target);
    expect(sample.ec).toBe(13312);
  });

  it("GcMonitor.sample aggregates column mode output", async () => {
    vi.mocked(runJdkTool).mockResolvedValue(
      commandResult(
        `Timestamp           S0C         S1C         S0U         S1U          EC           EU           OC           OU          MC         MU       CCSC      CCSU     YGC     YGCT     FGC    FGCT     CGC    CGCT       GCT\n` +
          `            1.0         0.0         0.0         0.0         0.0      13312.0       1024.0     103424.0          0.0        0.0        0.0       0.0       0.0      0     0.000     0     0.000     0     0.000     0.000\n` +
          `            2.0         0.0         0.0         0.0         0.0      13312.0       1024.0     103424.0          0.0        0.0        0.0       0.0       0.0      2     0.010     1     0.020     0     0.000     0.030\n`,
      ),
    );
    const monitor = new GcMonitor({ config: {} });
    const seen: number[] = [];
    const stats = await monitor.sample(target, {
      intervalMs: 1000,
      durationMs: 2000,
      onSample: (sample) => {
        seen.push(sample.ygc);
      },
    });
    expect(stats.totalGcCount).toBe(3);
    expect(seen).toEqual([0, 2]);
  });
});
