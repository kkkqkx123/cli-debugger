/**
 * Unit tests for NodeProfiler (src/perf/profilers/node.ts)
 *
 * The CDP transport, profile parsers, node tools and process spawning are
 * mocked so sampling flows and their failure matrix run deterministically.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PerfError, PerfErrorCode } from "../../errors.js";

const connectMock = vi.fn();
const sendMock = vi.fn();
const onEventMock = vi.fn();
const closeMock = vi.fn();
const transportInstances: Array<{ host: string; port: number; timeout: number }> = [];

const parseCpuProfileMock = vi.fn();
const nodeHotSpotsMock = vi.fn();
const parseGcLogMock = vi.fn();
const findLatestCpuProfileMock = vi.fn();
const resolveNodeExecutableMock = vi.fn();
const spawnMock = vi.fn();
const fsReadFileMock = vi.fn();
const fsMkdirMock = vi.fn();

vi.mock("../../../cdp/transport.js", () => ({
  CdpTransport: class {
    host: string;
    port: number;
    timeout: number;
    constructor(host: string, port: number, timeout: number) {
      this.host = host;
      this.port = port;
      this.timeout = timeout;
      transportInstances.push({ host, port, timeout });
    }
    connect = connectMock;
    send = sendMock;
    onEvent = onEventMock;
    close = closeMock;
  },
}));

vi.mock("../../parsers/node/node-cpuprofile.js", () => ({
  parseNodeCpuProfile: parseCpuProfileMock,
  nodeHotSpots: nodeHotSpotsMock,
}));

vi.mock("../../parsers/node/node-gc.js", () => ({
  parseNodeGcLog: parseGcLogMock,
}));

vi.mock("../../tools/node.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tools/node.js")>();
  return {
    ...actual,
    findLatestCpuProfile: findLatestCpuProfileMock,
    resolveNodeExecutable: resolveNodeExecutableMock,
  };
});

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("node:fs/promises", () => ({
  default: {
    readFile: fsReadFileMock,
    mkdir: fsMkdirMock,
  },
}));

const { NodeProfiler } = await import("../node.js");

const jsTarget = { pid: 10, runtime: "js", source: "pid" } as never;
const cdpTarget = {
  pid: 10,
  runtime: "js",
  source: "pid",
  cdpEndpoint: "ws://127.0.0.1:9333",
} as never;

function parsedProfile() {
  return { samples: [1, 2, 3], foldedStacks: ["main;run 1"], nodes: [] };
}

beforeEach(() => {
  transportInstances.length = 0;
  connectMock.mockReset().mockResolvedValue(undefined);
  sendMock.mockReset();
  onEventMock.mockReset();
  closeMock.mockReset().mockResolvedValue(undefined);
  parseCpuProfileMock.mockReset().mockReturnValue(parsedProfile());
  nodeHotSpotsMock.mockReset().mockReturnValue([{ symbol: "main", percentage: 80 }]);
  parseGcLogMock.mockReset().mockReturnValue([]);
  findLatestCpuProfileMock.mockReset().mockResolvedValue("/tmp/latest.cpuprofile");
  resolveNodeExecutableMock.mockReset().mockReturnValue("/usr/bin/node");
  spawnMock.mockReset().mockReturnValue({ pid: 4242, unref: vi.fn() });
  fsReadFileMock.mockReset();
  fsMkdirMock.mockReset().mockResolvedValue(undefined);
  delete process.env["DEBUGGER_PERF_NODE_INSPECTOR_PORT"];
});

describe("parse helpers", () => {
  it("delegates cpuprofile parsing to the parser", async () => {
    const profiler = new NodeProfiler();
    const parsed = parsedProfile();
    parseCpuProfileMock.mockReturnValue(parsed);
    fsReadFileMock.mockResolvedValue("{}");
    const outcome = await profiler.parseCpuProfile("/tmp/a.cpuprofile");
    expect(fsReadFileMock).toHaveBeenCalledWith("/tmp/a.cpuprofile", "utf8");
    expect(outcome).toBe(parsed);
  });

  it("maps unreadable cpuprofile files to InvalidInput", async () => {
    const profiler = new NodeProfiler();
    fsReadFileMock.mockRejectedValue(new Error("ENOENT"));
    await expect(profiler.parseCpuProfile("/tmp/missing")).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "CPU profile file is not readable: /tmp/missing",
      suggestions: ["Check that the path exists and is readable."],
    });
  });

  it("delegates gc log parsing to the parser", async () => {
    const profiler = new NodeProfiler();
    fsReadFileMock.mockResolvedValue("[1234] Scavenge 2.0 -> 1.0");
    parseGcLogMock.mockReturnValue([{ timestamp: 1, type: "Scavenge", pauseMs: 1, heapBeforeMb: 2, heapAfterMb: 1 }]);
    const events = await profiler.parseGcLog("/tmp/gc.log");
    expect(events).toHaveLength(1);
    expect(parseGcLogMock).toHaveBeenCalledWith("[1234] Scavenge 2.0 -> 1.0");
  });

  it("maps unreadable gc logs to InvalidInput", async () => {
    const profiler = new NodeProfiler();
    fsReadFileMock.mockRejectedValue(new Error("ENOENT"));
    await expect(profiler.parseGcLog("/tmp/missing")).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "GC log file is not readable: /tmp/missing",
      suggestions: ["Run node with --trace-gc and capture stderr."],
    });
  });
});

describe("cdpCpuProfile", () => {
  it("rejects invalid durations with InvalidInput", async () => {
    const profiler = new NodeProfiler();
    await expect(profiler.cdpCpuProfile(jsTarget, { durationMs: 0 })).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "Invalid CDP sampling duration: 0",
      suggestions: ["Provide a positive durationMs in milliseconds."],
    });
    await expect(profiler.cdpCpuProfile(jsTarget, { durationMs: Number.NaN })).rejects.toThrow(
      PerfError,
    );
  });

  it("wraps connect failures into AttachFailed with inspect hints", async () => {
    connectMock.mockRejectedValue(new Error("ECONNREFUSED"));
    const profiler = new NodeProfiler();
    await expect(profiler.cdpCpuProfile(cdpTarget, { durationMs: 100 })).rejects.toMatchObject({
      code: PerfErrorCode.AttachFailed,
      message: "Failed to connect to CDP endpoint ws://127.0.0.1:9333: ECONNREFUSED",
      suggestions: expect.arrayContaining([
        "Launch node with --inspect to expose the CDP endpoint.",
      ]),
    });
    expect(closeMock).not.toHaveBeenCalled();
  });

  it("drives the Profiler domain in order and maps the result", async () => {
    sendMock.mockImplementation(async (method: string) => {
      if (method === "Profiler.stop") return { profile: { nodes: [1], samples: [2], timeDeltas: [3] } };
      return {};
    });
    const profiler = new NodeProfiler();
    const outcome = await profiler.cdpCpuProfile(cdpTarget, { durationMs: 50 });
    expect(transportInstances[0]).toEqual({ host: "127.0.0.1", port: 9333, timeout: 30000 });
    expect(sendMock.mock.calls.map((call) => call[0])).toEqual([
      "Profiler.enable",
      "Profiler.setSamplingInterval",
      "Profiler.start",
      "Profiler.stop",
    ]);
    expect(sendMock).toHaveBeenNthCalledWith(2, "Profiler.setSamplingInterval", { interval: 100 });
    expect(parseCpuProfileMock).toHaveBeenCalledWith(
      JSON.stringify({ nodes: [1], samples: [2], timeDeltas: [3] }),
    );
    expect(outcome).toMatchObject({
      tool: "cdp",
      durationMs: 50,
      sampleCount: 3,
      foldedStacks: ["main;run 1"],
      hotSpots: [{ symbol: "main", percentage: 80 }],
    });
    expect(closeMock).toHaveBeenCalled();
  });

  it("truncates hot spots to twenty entries", async () => {
    sendMock.mockResolvedValue({ profile: { nodes: [] } });
    nodeHotSpotsMock.mockReturnValue(
      Array.from({ length: 30 }, (_, index) => ({ symbol: `f${index}`, percentage: index })),
    );
    const profiler = new NodeProfiler();
    const outcome = await profiler.cdpCpuProfile(cdpTarget, { durationMs: 10 });
    expect(outcome.hotSpots).toHaveLength(20);
  });

  it("raises OutputParseError when Profiler.stop has no profile", async () => {
    sendMock.mockResolvedValue({});
    const profiler = new NodeProfiler();
    await expect(profiler.cdpCpuProfile(cdpTarget, { durationMs: 10 })).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "CDP Profiler.stop returned no profile",
      suggestions: ["Retry sampling with a longer duration."],
    });
    expect(closeMock).toHaveBeenCalled();
  });

  it("falls back to the env-provided inspector port", async () => {
    process.env["DEBUGGER_PERF_NODE_INSPECTOR_PORT"] = "9777";
    sendMock.mockResolvedValue({ profile: { nodes: [] } });
    const profiler = new NodeProfiler();
    await profiler.cdpCpuProfile(jsTarget, { durationMs: 10 });
    expect(transportInstances[0]?.port).toBe(9777);
  });

  it("honours the configured inspector port over the environment", async () => {
    process.env["DEBUGGER_PERF_NODE_INSPECTOR_PORT"] = "9777";
    sendMock.mockResolvedValue({ profile: { nodes: [] } });
    const profiler = new NodeProfiler();
    await profiler.cdpCpuProfile(jsTarget, { durationMs: 10, cdpPort: 9888 });
    expect(transportInstances[0]?.port).toBe(9888);
  });

  it("rejects endpoints with invalid ports", async () => {
    sendMock.mockResolvedValue({ profile: {} });
    const profiler = new NodeProfiler();
    await expect(
      profiler.cdpCpuProfile(
        { pid: 10, runtime: "js", cdpEndpoint: "ws://127.0.0.1:0" } as never,
        { durationMs: 10 },
      ),
    ).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "Invalid CDP endpoint port: 'ws://127.0.0.1:0'",
    });
  });
});

describe("cdpHeapSnapshot", () => {
  it("aggregates snapshot chunks into a histogram", async () => {
    sendMock.mockResolvedValue({});
    onEventMock.mockImplementation((event: string, handler: (params: Record<string, unknown>) => void) => {
      if (event === "HeapProfiler.addHeapSnapshotChunk") {
        handler({
          chunk: JSON.stringify({
            snapshot: {
              meta: {
                node_fields: ["type", "name", "id", "self_size", "edge_count", "trace_node_id", "detachedness"],
                node_types: [["hidden", "array", "string", "object", "code", "closure"]],
              },
            },
            nodes: [3, 1, 1, 12, 0, 0, 0, 1, 2, 2, 10, 0, 0, 0],
            strings: ["", "Object", "Array"],
          }),
        });
      }
    });
    const profiler = new NodeProfiler();
    const outcome = await profiler.cdpHeapSnapshot(cdpTarget);
    expect(sendMock).toHaveBeenCalledWith("HeapProfiler.enable");
    expect(sendMock).toHaveBeenCalledWith("HeapProfiler.takeHeapSnapshot", {
      reportProgress: false,
    });
    expect(outcome.rows.map((row) => row.className)).toEqual(["object:Object", "array:Array"]);
    expect(outcome.totalBytes).toBe(22);
    expect(outcome.totalInstances).toBe(2);
    expect(closeMock).toHaveBeenCalled();
  });

  it("raises OutputParseError when no chunks arrive", async () => {
    sendMock.mockResolvedValue({});
    const profiler = new NodeProfiler();
    await expect(profiler.cdpHeapSnapshot(cdpTarget)).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "CDP heap snapshot returned no chunks",
    });
  });

  it("raises OutputParseError on invalid snapshot JSON", async () => {
    sendMock.mockResolvedValue({});
    onEventMock.mockImplementation((event: string, handler: (params: Record<string, unknown>) => void) => {
      if (event === "HeapProfiler.addHeapSnapshotChunk") {
        handler({ chunk: "not-json" });
      }
    });
    const profiler = new NodeProfiler();
    await expect(profiler.cdpHeapSnapshot(cdpTarget)).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "Failed to parse CDP heap snapshot: invalid JSON",
    });
  });

  it("raises OutputParseError when metadata is missing", async () => {
    sendMock.mockResolvedValue({});
    onEventMock.mockImplementation((event: string, handler: (params: Record<string, unknown>) => void) => {
      if (event === "HeapProfiler.addHeapSnapshotChunk") {
        handler({ chunk: '{"nodes": [1, 2], "strings": ["Object"]}' });
      }
    });
    const profiler = new NodeProfiler();
    await expect(profiler.cdpHeapSnapshot(cdpTarget)).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "CDP heap snapshot is missing node metadata",
    });
  });

  it("raises OutputParseError when the snapshot has no type entries", async () => {
    sendMock.mockResolvedValue({});
    onEventMock.mockImplementation((event: string, handler: (params: Record<string, unknown>) => void) => {
      if (event === "HeapProfiler.addHeapSnapshotChunk") {
        handler({
          chunk: JSON.stringify({
            snapshot: {
              meta: {
                node_fields: ["type", "name", "id", "self_size", "edge_count", "trace_node_id", "detachedness"],
                node_types: [["hidden", "array"]],
              },
            },
            nodes: [],
            strings: [],
          }),
        });
      }
    });
    const profiler = new NodeProfiler();
    await expect(profiler.cdpHeapSnapshot(cdpTarget)).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "CDP heap snapshot contained no type entries",
    });
  });

  it("ignores non-string chunks", async () => {
    sendMock.mockResolvedValue({});
    onEventMock.mockImplementation((event: string, handler: (params: Record<string, unknown>) => void) => {
      if (event === "HeapProfiler.addHeapSnapshotChunk") {
        handler({ chunk: 42 });
      }
    });
    const profiler = new NodeProfiler();
    await expect(profiler.cdpHeapSnapshot(cdpTarget)).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "CDP heap snapshot returned no chunks",
    });
  });

  it("wraps connect failures into AttachFailed", async () => {
    connectMock.mockRejectedValue(new Error("timeout"));
    const profiler = new NodeProfiler();
    await expect(profiler.cdpHeapSnapshot(cdpTarget)).rejects.toMatchObject({
      code: PerfErrorCode.AttachFailed,
      message: "Failed to connect to CDP endpoint ws://127.0.0.1:9333: timeout",
      suggestions: ["Launch node with --inspect to expose the CDP endpoint."],
    });
  });
});

describe("launch", () => {
  it("rejects empty commands with InvalidInput", async () => {
    const profiler = new NodeProfiler();
    await expect(profiler.launch([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "Node launch requires a script to run",
    });
  });

  it("spawns node with profiling flags detached", async () => {
    const profiler = new NodeProfiler({ config: { outputDir: "/tmp/prof" } });
    const outcome = await profiler.launch(["app.js", "--flag"], {
      profile: true,
      heapProfile: true,
      traceGc: true,
      nodeArgs: ["--max-old-space-size=4096"],
    });
    expect(fsMkdirMock).toHaveBeenCalledWith("/tmp/prof", { recursive: true });
    expect(spawnMock).toHaveBeenCalledWith(
      "/usr/bin/node",
      [
        "--cpu-prof",
        "--cpu-prof-dir",
        "/tmp/prof",
        "--heap-prof",
        "--heap-prof-dir",
        "/tmp/prof",
        "--trace-gc",
        "--max-old-space-size=4096",
        "app.js",
        "--flag",
      ],
      { stdio: "ignore", detached: true },
    );
    expect(outcome).toEqual({ pid: 4242, logDir: "/tmp/prof" });
  });

  it("adds no profiling flags by default", async () => {
    const profiler = new NodeProfiler();
    await profiler.launch(["app.js"]);
    const [, args] = spawnMock.mock.calls[0] as unknown as [string, string[]];
    expect(args).toEqual(["app.js"]);
  });

  it("raises SpawnFailed when the child has no pid", async () => {
    spawnMock.mockReturnValue({ pid: undefined, unref: vi.fn() });
    const profiler = new NodeProfiler();
    await expect(profiler.launch(["app.js"])).rejects.toMatchObject({
      code: PerfErrorCode.SpawnFailed,
      message: "Failed to launch Node with profiling flags",
    });
  });
});

describe("latestCpuProfile", () => {
  it("delegates to the node tool helper", async () => {
    const profiler = new NodeProfiler();
    await expect(profiler.latestCpuProfile("/tmp/out")).resolves.toBe("/tmp/latest.cpuprofile");
    expect(findLatestCpuProfileMock).toHaveBeenCalledWith("/tmp/out");
  });

  it("falls back to the configured output dir", async () => {
    const profiler = new NodeProfiler({ config: { outputDir: "/tmp/cfg" } });
    await profiler.latestCpuProfile();
    expect(findLatestCpuProfileMock).toHaveBeenCalledWith("/tmp/cfg");
  });
});
