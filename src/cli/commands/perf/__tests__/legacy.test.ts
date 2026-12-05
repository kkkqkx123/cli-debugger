/**
 * Unit tests for legacy perf commands (src/cli/commands/perf/legacy.ts)
 *
 * The shared perf helpers, filesystem and dynamic perf-domain imports are
 * mocked so command registration, argument validation and dispatch are
 * exercised deterministically behind the DEBUGGER_PERF_LEGACY=1 opt-in.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

const createAnalyzerMock = vi.fn();
const createPerfAnalyzerMock = vi.fn();
const resolveTargetMock = vi.fn();
const emitResultMock = vi.fn();
const confirmDestructiveMock = vi.fn();
const handleFailureMock = vi.fn();
const writeErrorMock = vi.fn();
const writeSuccessMock = vi.fn();
const getOutputModeMock = vi.fn(() => "text");

vi.mock("../shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared.js")>();
  return {
    ...actual,
    createAnalyzer: createAnalyzerMock,
    createPerfAnalyzer: createPerfAnalyzerMock,
    resolveTarget: resolveTargetMock,
    emitResult: emitResultMock,
    confirmDestructive: confirmDestructiveMock,
    handleFailure: handleFailureMock,
    writeError: writeErrorMock,
    writeSuccess: writeSuccessMock,
    outputModeOf: (options: { json?: boolean }, context: { getOutputMode: () => string }) =>
      options.json === true ? "json" : context.getOutputMode(),
  };
});

const fsReadFileMock = vi.fn();
vi.mock("node:fs/promises", () => ({
  readFile: fsReadFileMock,
}));

const cpuDiffMock = vi.fn();
vi.mock("../../../../perf/compose/cpu-diff.js", () => ({
  cpuDiff: cpuDiffMock,
}));

const getPerfToolMock = vi.fn();
vi.mock("../../../../perf/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../perf/registry.js")>();
  return {
    ...actual,
    getPerfTool: getPerfToolMock,
  };
});

const sshRunMock = vi.fn();
vi.mock("../../../../perf/runners/ssh-runner.js", () => ({
  parseSshEndpoint: vi.fn(() => ({ host: "host", user: "u", port: 22 })),
  SshCommandRunner: class {
    run = sshRunMock;
  },
}));

const { registerLegacyCommands } = await import("../legacy.js");

const target = { pid: 99, runtime: "jvm", source: "pid" };

function makeAnalyzer() {
  return {
    heap: {
      inspect: vi.fn(async () => ({ totalBytes: 10 })),
      histogram: vi.fn(async () => ({ rows: [] })),
      dump: vi.fn(async () => ({ file: "/tmp/hdump", sizeBytes: 2048 })),
    },
    threads: { dump: vi.fn(async () => ({ threads: [] })) },
    compose: {
      cpuProfile: vi.fn(async () => ({ tool: "perf", durationMs: 8000, sampleCount: 0, foldedStacks: [], hotSpots: [] })),
      hang: vi.fn(async () => ({ verdict: { kind: "unknown", confidence: 0 } })),
      lock: vi.fn(async () => ({ contentions: [], deadlocks: [] })),
      ioProfile: vi.fn(async () => ({ durationMs: 5000, readBytes: 0, writeBytes: 0, syscallBreakdown: [] })),
      baseline: vi.fn(async () => ({ capturedAt: new Date(), current: {}, findings: [] })),
    },
    report: { save: vi.fn(async () => ({ file: "/tmp/report.json" })) },
    system: {
      snapshot: vi.fn(async () => ({ rssBytes: 1 })),
      system: vi.fn(async () => ({ loadAvg: 1 })),
      cgroup: vi.fn(async () => ({ limits: {} })),
    },
    php: { dump: vi.fn(async () => []), xdebug: vi.fn(async () => ({ file: "/tmp/cachegrind.out" })) },
    node: { parseGcLog: vi.fn(async () => []) },
    nodeDiagnostics: {
      report: vi.fn(async () => ({})),
      eventLoopDelay: vi.fn(async () => ({ delayMs: 1 })),
      heapSnapshot: vi.fn(async () => ({ rows: [] })),
    },
    syscall: { summary: vi.fn(async () => ({ totalMs: 0 })) },
    native: {
      cachegrind: vi.fn(async () => ({ file: "/tmp/cg.out" })),
      helgrind: vi.fn(async () => ({ races: [] })),
    },
  };
}

let analyzer: ReturnType<typeof makeAnalyzer>;

let exitSpy: ReturnType<typeof vi.spyOn>;

class ProcessExitError extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

const fakeContext = {
  getOutputMode: getOutputModeMock,
  sessionManager: {},
  isDaemonMode: () => false,
  getDaemonClient: () => null,
} as never;

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerLegacyCommands(program, fakeContext);
  return program;
}

beforeEach(() => {
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
    throw new ProcessExitError(code);
  }) as never);
  analyzer = makeAnalyzer();
  createAnalyzerMock.mockReset().mockReturnValue(analyzer);
  createPerfAnalyzerMock.mockReset().mockReturnValue({} as never);
  resolveTargetMock.mockReset().mockResolvedValue(target);
  emitResultMock.mockReset();
  confirmDestructiveMock.mockReset();
  handleFailureMock.mockReset();
  writeErrorMock.mockReset();
  writeSuccessMock.mockReset();
  getOutputModeMock.mockClear();
  cpuDiffMock.mockReset().mockReturnValue({ added: [], removed: [], changed: [], findings: [] });
  getPerfToolMock.mockReset();
  sshRunMock.mockReset().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 });
  fsReadFileMock.mockReset();
  process.env["DEBUGGER_PERF_LEGACY"] = "1";
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env["DEBUGGER_PERF_LEGACY"];
});

describe("registration gating", () => {
  it("registers no commands when DEBUGGER_PERF_LEGACY is unset", () => {
    delete process.env["DEBUGGER_PERF_LEGACY"];
    const program = makeProgram();
    expect(program.commands).toHaveLength(0);
  });

  it("registers the legacy command set when enabled", () => {
    const program = makeProgram();
    const names = program.commands.map((command) => command.name());
    expect(names.length).toBeGreaterThan(40);
    for (const expected of [
      "heap",
      "histo",
      "dump",
      "threads",
      "cpu",
      "cpu-diff",
      "hang",
      "lock",
      "io",
      "system",
      "baseline",
      "exec",
      "node-gc",
      "php-xdebug",
    ]) {
      expect(names).toContain(expected);
    }
  });
});

describe("heap commands", () => {
  it("heap inspects the resolved target", async () => {
    await makeProgram().parseAsync(["heap", "--pid", "99"], { from: "user" });
    expect(resolveTargetMock).toHaveBeenCalled();
    expect(analyzer.heap.inspect).toHaveBeenCalledWith(target);
    expect(emitResultMock).toHaveBeenCalledWith("heap", { totalBytes: 10 }, "text");
  });

  it("histo skips the destructive confirmation without --live", async () => {
    await makeProgram().parseAsync(["histo", "--pid", "99"], { from: "user" });
    expect(confirmDestructiveMock).not.toHaveBeenCalled();
    expect(analyzer.heap.histogram).toHaveBeenCalledWith(target, {
      live: undefined,
      top: undefined,
    });
  });

  it("histo --live confirms the destructive jmap and forwards top", async () => {
    await makeProgram().parseAsync(["histo", "--pid", "99", "--live", "--top", "50"], { from: "user" });
    expect(confirmDestructiveMock).toHaveBeenCalledWith(expect.objectContaining({ live: true }), "jmap", "text");
    expect(analyzer.heap.histogram).toHaveBeenCalledWith(target, { live: true, top: 50 });
  });

  it("dump confirms destructiveness and reports the artifact", async () => {
    await makeProgram().parseAsync(["dump", "--pid", "99"], { from: "user" });
    expect(confirmDestructiveMock).toHaveBeenCalledWith(expect.anything(), "dump", "text");
    expect(createAnalyzerMock).toHaveBeenCalledWith(
      expect.objectContaining({ allowDestructive: true }),
      fakeContext,
    );
    expect(writeSuccessMock).toHaveBeenCalledWith("Heap dumped to /tmp/hdump (2048 bytes)", "text");
  });

  it("threads forwards the deadlock filter", async () => {
    await makeProgram().parseAsync(["threads", "--pid", "99", "--only-deadlocks"], { from: "user" });
    expect(analyzer.threads.dump).toHaveBeenCalledWith(target, { onlyDeadlocks: true });
  });

  it("propagates failures to handleFailure", async () => {
    analyzer.heap.inspect.mockRejectedValue(new Error("jmap failed"));
    await makeProgram().parseAsync(["heap", "--pid", "99"], { from: "user" });
    expect(handleFailureMock).toHaveBeenCalledWith(expect.any(Error), "text");
  });
});

describe("cpu command", () => {
  it("samples with the default duration", async () => {
    await makeProgram().parseAsync(["cpu", "--pid", "99"], { from: "user" });
    expect(analyzer.compose.cpuProfile).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ durationMs: 8000 }),
    );
    expect(emitResultMock).toHaveBeenCalledWith("cpu", expect.anything(), "text");
    expect(analyzer.report.save).not.toHaveBeenCalled();
  });

  it("saves the report when --output-file is given", async () => {
    await makeProgram().parseAsync(
      ["cpu", "--pid", "99", "--output-file", "report.json"],
      { from: "user" },
    );
    expect(analyzer.report.save).toHaveBeenCalledWith(expect.anything(), {
      name: "report.json",
      format: "json",
    });
    expect(writeSuccessMock).toHaveBeenCalledWith("CPU profile saved to /tmp/report.json", "text");
  });
});

describe("validation gates", () => {
  it("cpu-diff exits 1 without baseline and current", async () => {
    await makeProgram().parseAsync(["cpu-diff"], { from: "user" });
    expect(writeErrorMock).toHaveBeenCalledWith(
      "cpu-diff requires --baseline and --current profile files",
      "text",
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("cpu-diff reads both profiles and diffs them", async () => {
    const profile = { tool: "perf", durationMs: 1000, sampleCount: 0, foldedStacks: [], hotSpots: [] };
    fsReadFileMock.mockResolvedValue(JSON.stringify(profile));
    await makeProgram().parseAsync(
      ["cpu-diff", "--baseline", "b.json", "--current", "c.json"],
      { from: "user" },
    );
    expect(cpuDiffMock).toHaveBeenCalledWith(profile, profile, { top: 20 });
    expect(emitResultMock).toHaveBeenCalledWith("cpu-diff", expect.anything(), "text");
  });

  it("exec exits 1 without --tool", async () => {
    await makeProgram().parseAsync(["exec"], { from: "user" });
    expect(writeErrorMock).toHaveBeenCalledWith("perf exec requires --tool <name>", "text");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("exec exits 3 for unknown tools", async () => {
    getPerfToolMock.mockReturnValue(undefined);
    await makeProgram().parseAsync(["exec", "--tool", "nope"], { from: "user" });
    expect(writeErrorMock).toHaveBeenCalledWith("Unknown perf tool 'nope'", "text");
    expect(exitSpy).toHaveBeenCalledWith(3);
  });

  it("exec runs a registered tool locally", async () => {
    getPerfToolMock.mockReturnValue({ run: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 })) });
    await makeProgram().parseAsync(["exec", "--tool", "jps"], { from: "user" });
    expect(emitResultMock).toHaveBeenCalledWith("exec", expect.anything(), "text");
    expect(sshRunMock).not.toHaveBeenCalled();
  });

  it("exec delegates to SSH when --ssh is given", async () => {
    await makeProgram().parseAsync(["exec", "--tool", "jstat", "--ssh", "ssh://u@host", "gc"], { from: "user" });
    expect(sshRunMock).toHaveBeenCalledWith("jstat", ["gc"], { timeout: 30000 });
    expect(getPerfToolMock).not.toHaveBeenCalled();
  });

  it("node-gc exits 1 without --log", async () => {
    await makeProgram().parseAsync(["node-gc"], { from: "user" });
    expect(writeErrorMock).toHaveBeenCalledWith("node-gc requires --log <path>", "text");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe("composition commands", () => {
  it("hang forwards sample counts", async () => {
    await makeProgram().parseAsync(["hang", "--pid", "99", "--samples", "5", "--interval", "250"], { from: "user" });
    expect(analyzer.compose.hang).toHaveBeenCalledWith(target, { samples: 5, intervalMs: 250 });
    expect(emitResultMock).toHaveBeenCalledWith("hang", expect.anything(), "text");
  });

  it("lock falls back to auto for unknown tool names", async () => {
    await makeProgram().parseAsync(["lock", "--pid", "99", "--tool", "bogus"], { from: "user" });
    expect(analyzer.compose.lock).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ tool: "auto", durationMs: 5000 }),
    );
  });

  it("lock accepts helgrind with a wrapped command", async () => {
    await makeProgram().parseAsync(
      ["lock", "--pid", "99", "--tool", "helgrind", "--command", "app", "run"],
      { from: "user" },
    );
    expect(analyzer.compose.lock).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ tool: "helgrind", command: ["app", "run"] }),
    );
  });

  it("system aggregates process, system and cgroup snapshots", async () => {
    await makeProgram().parseAsync(["system", "--pid", "99"], { from: "user" });
    expect(emitResultMock).toHaveBeenCalledWith(
      "system",
      { process: { rssBytes: 1 }, system: { loadAvg: 1 }, cgroup: { limits: {} } },
      "text",
    );
  });

  it("baseline normalizes the capture scope", async () => {
    await makeProgram().parseAsync(["baseline", "--pid", "99", "--capture", "cpu"], { from: "user" });
    expect(analyzer.compose.baseline).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ capture: "cpu" }),
    );
    await makeProgram().parseAsync(["baseline", "--pid", "99", "--capture", "bogus"], { from: "user" });
    expect(analyzer.compose.baseline).toHaveBeenLastCalledWith(
      target,
      expect.objectContaining({ capture: "full" }),
    );
  });

  it("php-xdebug confirms destructiveness", async () => {
    await makeProgram().parseAsync(["php-xdebug", "php", "app.php"], { from: "user" });
    expect(confirmDestructiveMock).toHaveBeenCalledWith(expect.anything(), "xdebug", "text");
    expect(emitResultMock).toHaveBeenCalledWith("php-xdebug", { file: "/tmp/cachegrind.out" }, "text");
  });
});
