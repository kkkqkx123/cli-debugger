/**
 * Tests for Go/Python/Node profilers with mocked transports
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoProfiler } from "../go.js";
import { PythonProfiler } from "../python.js";
import { NodeProfiler } from "../node.js";
import { PerfError } from "../../errors.js";
import type { PerfTarget } from "../../types/index.js";

const goTarget: PerfTarget = {
  pid: 4242,
  runtime: "go",
  source: "endpoint",
  pprofEndpoint: "http://127.0.0.1:16060/debug/pprof/",
};

const pyTarget: PerfTarget = { pid: 4242, runtime: "python", source: "pid" };

const jsTarget: PerfTarget = {
  pid: 4242,
  runtime: "js",
  source: "endpoint",
  cdpEndpoint: "ws://127.0.0.1:19229",
};

const TOP = `File: app
Type: cpu
Duration: 2s, Total samples = 1.49s (74.46%)
Showing nodes accounting for 1.49s, 100% of 1.49s total
      flat  flat%   sum%        cum   cum%
     1.48s 99.33% 99.33%      1.49s   100%  main.busy (inline)
`;

const GOROUTINE = `goroutine profile: total 1
goroutine 1 [running]:
main.main()
\t/tmp/main.go:10
`;

vi.mock("../../tools/go-pprof.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tools/go-pprof.js")>();
  return {
    ...actual,
    fetchPprofProfile: vi.fn(),
    fetchPprofText: vi.fn(),
    renderPprofTop: vi.fn(),
    probePprofEndpoint: vi.fn(),
  };
});

vi.mock("../../tools/python.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tools/python.js")>();
  return { ...actual, runPySpy: vi.fn(), runCProfileCapture: vi.fn() };
});

const goTools = (await import("../../tools/go-pprof.js")) as unknown as {
  fetchPprofProfile: ReturnType<typeof vi.fn>;
  fetchPprofText: ReturnType<typeof vi.fn>;
  renderPprofTop: ReturnType<typeof vi.fn>;
  probePprofEndpoint: ReturnType<typeof vi.fn>;
};

const pyTools = (await import("../../tools/python.js")) as unknown as {
  runPySpy: ReturnType<typeof vi.fn>;
  runCProfileCapture: ReturnType<typeof vi.fn>;
};

function commandResult(stdout: string): {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
} {
  return { exitCode: 0, stdout, stderr: "", durationMs: 1 };
}

describe("runtime profilers", () => {
  beforeEach(() => {
    vi.mocked(goTools.fetchPprofProfile).mockReset();
    vi.mocked(goTools.fetchPprofText).mockReset();
    vi.mocked(goTools.renderPprofTop).mockReset();
    vi.mocked(goTools.probePprofEndpoint).mockReset();
    vi.mocked(pyTools.runPySpy).mockReset();
    vi.mocked(pyTools.runCProfileCapture).mockReset();
  });

  it("GoProfiler.detect reports endpoint status", async () => {
    vi.mocked(goTools.probePprofEndpoint).mockResolvedValue(true);
    const profiler = new GoProfiler({ config: {} });
    const result = await profiler.detect(goTarget);
    expect(result.enabled).toBe(true);
    expect(result.profiles).toContain("goroutine");
  });

  it("GoProfiler.cpu renders fetched profiles", async () => {
    vi.mocked(goTools.fetchPprofProfile).mockResolvedValue({
      file: "/tmp/x.pprof",
      bytes: 10,
    });
    vi.mocked(goTools.renderPprofTop).mockResolvedValue(TOP);
    const profiler = new GoProfiler({ config: {} });
    const profile = await profiler.cpu(goTarget, { durationMs: 2000 });
    expect(profile.kind).toBe("cpu");
    expect(profile.hotSpots[0]?.function).toContain("main.busy");
    expect(profiler.foldedStacks(profile)).toContain("main.busy");
  });

  it("GoProfiler.goroutine parses text views", async () => {
    vi.mocked(goTools.fetchPprofText).mockResolvedValue(GOROUTINE);
    const profiler = new GoProfiler({ config: {} });
    const dump = await profiler.goroutine(goTarget);
    expect(dump.goroutines).toHaveLength(1);
  });

  it("PythonProfiler.dump parses py-spy output", async () => {
    vi.mocked(pyTools.runPySpy).mockResolvedValue(
      commandResult(
        "Process 4242: python3 app.py\nThread 1 (main): running\n    main (app.py:10)\n",
      ),
    );
    const profiler = new PythonProfiler({ config: {} });
    const traces = await profiler.dump(pyTarget);
    expect(traces).toHaveLength(1);
    expect(traces[0]?.frames).toHaveLength(1);
  });

  it("PythonProfiler rejects non-python targets", async () => {
    const profiler = new PythonProfiler({ config: {} });
    await expect(
      profiler.dump({ pid: 1, runtime: "jvm", source: "pid" }),
    ).rejects.toBeInstanceOf(PerfError);
  });

  it("NodeProfiler parses local profile files", async () => {
    const profiler = new NodeProfiler({ config: {} });
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "node-prof-"));
    const file = join(dir, "test.cpuprofile");
    await writeFile(
      file,
      JSON.stringify({
        nodes: [
          {
            id: 1,
            callFrame: { functionName: "(root)", url: "", lineNumber: -1 },
            children: [2],
          },
          {
            id: 2,
            callFrame: { functionName: "work", url: "app.js", lineNumber: 1 },
          },
        ],
        samples: [2],
        timeDeltas: [100],
      }),
    );
    const parsed = await profiler.parseCpuProfile(file);
    expect(parsed.foldedStacks.length).toBe(1);
    await expect(
      profiler.parseCpuProfile(`${file}.missing`),
    ).rejects.toBeInstanceOf(PerfError);
    void jsTarget;
  });
});
