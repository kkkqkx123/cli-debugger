/**
 * NodeProfiler — Node.js and V8 performance analysis
 *
 * Two complementary paths: launch-time flags (node --cpu-prof /
 * --heap-prof / --trace-gc) for startup profiles, and runtime CDP
 * sampling (Profiler / HeapProfiler domains) through the shared
 * CdpTransport for running processes without restart.
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import { CdpTransport } from "../../cdp/transport.js";
import { readArtifactText } from "../store/artifacts.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import {
  nodeHotSpots,
  parseNodeCpuProfile,
} from "../parsers/node/node-cpuprofile.js";
import { parseNodeGcLog } from "../parsers/node/node-gc.js";
import { parseNodeProfProcess } from "../parsers/node/node-prof.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import {
  ensureJsTarget,
  findLatestCpuProfile,
  resolveNodeExecutable,
  runNodeProf,
} from "../tools/node.js";
import type {
  CpuProfile,
  GcEvent,
  HistogramResult,
  NodeCpuProfile,
  PerfTarget,
} from "../types/index.js";

/** Options for NodeProfiler */
export interface NodeProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for CDP CPU sampling */
export interface CdpCpuOptions {
  durationMs?: number;
  timeout?: number;
  cdpPort?: number;
}

/** Options for CDP heap snapshots */
export interface CdpHeapOptions {
  timeout?: number;
}

/** Options for launching a profiled process */
export interface NodeLaunchOptions {
  profile?: boolean;
  heapProfile?: boolean;
  traceGc?: boolean;
  outputDir?: string;
  nodeArgs?: string[];
}

/** Node.js performance analysis backed by V8 flags and CDP */
export class NodeProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: NodeProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  /** Parse an existing .cpuprofile JSON file */
  async parseCpuProfile(file: string): Promise<NodeCpuProfile> {
    let content: string;
    try {
      content = await fs.readFile(file, "utf8");
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `CPU profile file is not readable: ${file}`,
        ["Check that the path exists and is readable."],
        { cause: error },
      );
    }
    return parseNodeCpuProfile(content);
  }

  /** Parse a --trace-gc log file */
  async parseGcLog(file: string): Promise<GcEvent[]> {
    let content: string;
    try {
      content = await fs.readFile(file, "utf8");
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `GC log file is not readable: ${file}`,
        ["Run node with --trace-gc and capture stderr."],
        { cause: error },
      );
    }
    return parseNodeGcLog(content);
  }

  /** Parse an existing node --prof-process report */
  async parseProfProcess(file: string): Promise<CpuProfile> {
    let content: string;
    try {
      content = await readArtifactText(this.runner, file);
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Profiler report is not readable: ${file}`,
        ["Run `node --prof-process isolate-*.log > prof.txt` first."],
        { cause: error },
      );
    }
    return parseNodeProfProcess(content, file);
  }

  /** Run a command under node --prof and parse the processed report */
  async profProcess(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<CpuProfile> {
    const { processedOutput } = await runNodeProf(command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return parseNodeProfProcess(processedOutput);
  }

  /** Runtime CPU sampling through CDP Profiler domain */
  async cdpCpuProfile(
    target: PerfTarget,
    options: CdpCpuOptions = {},
  ): Promise<CpuProfile> {
    ensureJsTarget(target);
    const endpoint =
      target.cdpEndpoint ?? this.defaultCdpEndpoint(options.cdpPort);
    const { host, port } = splitCdpEndpoint(endpoint);
    const durationMs = options.durationMs ?? 5000;
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid CDP sampling duration: ${String(durationMs)}`,
        ["Provide a positive durationMs in milliseconds."],
      );
    }
    const timeout = options.timeout ?? this.config.timeout ?? 30000;
    const transport = new CdpTransport(host, port, timeout);
    await transport.connect().catch((error: unknown) => {
      throw new PerfError(
        PerfErrorCode.AttachFailed,
        `Failed to connect to CDP endpoint ${endpoint}: ${(error as Error).message}`,
        [
          "Launch node with --inspect to expose the CDP endpoint.",
          "Verify the inspector port and host are reachable.",
        ],
        { cause: error },
      );
    });
    try {
      await transport.send("Profiler.enable");
      await transport.send("Profiler.setSamplingInterval", { interval: 100 });
      await transport.send("Profiler.start");
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      const result = await transport.send("Profiler.stop");
      const profile = result["profile"] as
        | { nodes?: unknown[]; samples?: unknown[]; timeDeltas?: unknown[] }
        | undefined;
      if (profile === undefined) {
        throw new PerfError(
          PerfErrorCode.OutputParseError,
          "CDP Profiler.stop returned no profile",
          ["Retry sampling with a longer duration."],
        );
      }
      const parsed = parseNodeCpuProfile(JSON.stringify(profile));
      const hotSpots = nodeHotSpots(parsed);
      return {
        tool: "cdp",
        durationMs,
        sampleCount: parsed.samples.length,
        foldedStacks: parsed.foldedStacks,
        hotSpots: hotSpots.slice(0, 20).map((entry) => ({
          symbol: entry.symbol,
          percentage: entry.percentage,
        })),
      };
    } finally {
      await transport.close().catch(() => undefined);
    }
  }

  /** Runtime heap snapshot through CDP HeapProfiler domain */
  async cdpHeapSnapshot(
    target: PerfTarget,
    options: CdpHeapOptions = {},
  ): Promise<HistogramResult> {
    ensureJsTarget(target);
    const endpoint = target.cdpEndpoint ?? this.defaultCdpEndpoint();
    const { host, port } = splitCdpEndpoint(endpoint);
    const timeout = options.timeout ?? this.config.timeout ?? 60000;
    const transport = new CdpTransport(host, port, timeout);
    await transport.connect().catch((error: unknown) => {
      throw new PerfError(
        PerfErrorCode.AttachFailed,
        `Failed to connect to CDP endpoint ${endpoint}: ${(error as Error).message}`,
        ["Launch node with --inspect to expose the CDP endpoint."],
        { cause: error },
      );
    });
    const chunks: string[] = [];
    try {
      transport.onEvent("HeapProfiler.addHeapSnapshotChunk", (params) => {
        const chunk = params["chunk"];
        if (typeof chunk === "string") {
          chunks.push(chunk);
        }
      });
      await transport.send("HeapProfiler.enable");
      await transport.send("HeapProfiler.takeHeapSnapshot", {
        reportProgress: false,
      });
      const snapshot = chunks.join("");
      if (snapshot === "") {
        throw new PerfError(
          PerfErrorCode.OutputParseError,
          "CDP heap snapshot returned no chunks",
          ["Retry the snapshot on an idle process."],
        );
      }
      return heapSnapshotToHistogram(snapshot);
    } finally {
      await transport.close().catch(() => undefined);
    }
  }

  /** Launch a Node process with profiling flags enabled */
  async launch(
    command: string[],
    options: NodeLaunchOptions = {},
  ): Promise<{ pid: number; logDir: string }> {
    if (command.length === 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "Node launch requires a script to run",
        ["Pass the script path and its arguments explicitly."],
      );
    }
    const outputDir = options.outputDir ?? this.config.outputDir ?? ".";
    await fs.mkdir(outputDir, { recursive: true });
    const node = resolveNodeExecutable({
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    const args: string[] = [];
    if (options.profile === true) {
      args.push("--cpu-prof", "--cpu-prof-dir", outputDir);
    }
    if (options.heapProfile === true) {
      args.push("--heap-prof", "--heap-prof-dir", outputDir);
    }
    if (options.traceGc === true) {
      args.push("--trace-gc");
    }
    for (const extra of options.nodeArgs ?? []) {
      args.push(extra);
    }
    args.push(...command);
    const child = spawn(node, args, {
      stdio: "ignore",
      detached: true,
    });
    if (child.pid === undefined) {
      throw new PerfError(
        PerfErrorCode.SpawnFailed,
        "Failed to launch Node with profiling flags",
        ["Check that the node executable is available."],
      );
    }
    child.unref();
    return { pid: child.pid, logDir: outputDir };
  }

  /** Find the newest .cpuprofile in a directory (launch output) */
  async latestCpuProfile(dir?: string): Promise<string> {
    return findLatestCpuProfile(dir ?? this.config.outputDir ?? ".");
  }

  private defaultCdpEndpoint(cdpPort?: number): string {
    const configured = process.env["DEBUGGER_PERF_NODE_INSPECTOR_PORT"];
    const port =
      cdpPort ??
      this.config.nodeInspectorPort ??
      (configured !== undefined && configured.trim() !== ""
        ? Number.parseInt(configured, 10)
        : 9229);
    return `ws://127.0.0.1:${port}`;
  }
}

function splitCdpEndpoint(endpoint: string): { host: string; port: number } {
  const normalized =
    endpoint.startsWith("ws://") || endpoint.startsWith("http")
      ? endpoint.replace(/^ws:\/\//, "http://")
      : `http://${endpoint}`;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid CDP endpoint: '${endpoint}'`,
      ["Use a ws://host:port endpoint from the inspector."],
      { cause: error },
    );
  }
  const port = url.port === "" ? 9229 : Number.parseInt(url.port, 10);
  if (!Number.isInteger(port) || port <= 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid CDP endpoint port: '${endpoint}'`,
      ["Use a ws://host:port endpoint from the inspector."],
    );
  }
  return { host: url.hostname === "" ? "127.0.0.1" : url.hostname, port };
}

function heapSnapshotToHistogram(snapshot: string): HistogramResult {
  let parsed: {
    snapshot?: { meta?: { node_fields?: unknown; node_types?: unknown } };
    nodes?: unknown;
    strings?: unknown;
  };
  try {
    parsed = JSON.parse(snapshot) as {
      snapshot?: { meta?: { node_fields?: unknown; node_types?: unknown } };
      nodes?: unknown;
      strings?: unknown;
    };
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse CDP heap snapshot: invalid JSON",
      ["Retry the snapshot on an idle process."],
      { cause: error },
    );
  }
  const strings = Array.isArray(parsed.strings)
    ? (parsed.strings.filter((entry): entry is string => typeof entry === "string"))
    : [];
  const nodes = Array.isArray(parsed.nodes)
    ? (parsed.nodes.filter((entry): entry is number => typeof entry === "number"))
    : [];
  const nodeFields = parsed.snapshot?.meta?.node_fields;
  const nodeTypes = parsed.snapshot?.meta?.node_types;
  if (
    !Array.isArray(nodeFields) ||
    !nodeFields.every((entry): entry is string => typeof entry === "string") ||
    !Array.isArray(nodeTypes) ||
    !Array.isArray(nodeTypes[0])
  ) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "CDP heap snapshot is missing node metadata",
      ["Retry the snapshot on an idle process with a supported Node version."],
    );
  }
  const typeIndex = nodeFields.indexOf("type");
  const nameIndex = nodeFields.indexOf("name");
  const selfSizeIndex = nodeFields.indexOf("self_size");
  if (typeIndex < 0 || nameIndex < 0 || selfSizeIndex < 0 || nodes.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "CDP heap snapshot contained no type entries",
      ["Retry the snapshot on an idle process."],
    );
  }
  const typeNames = (nodeTypes[0] as unknown[]).filter(
    (entry): entry is string => typeof entry === "string",
  );
  const fieldCount = nodeFields.length;
  if (nodes.length % fieldCount !== 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "CDP heap snapshot nodes do not match metadata",
      ["Retry the snapshot on an idle process."],
    );
  }
  const counts = new Map<string, { instances: number; bytes: number }>();
  for (let offset = 0; offset < nodes.length; offset += fieldCount) {
    const typeValue = nodes[offset + typeIndex] ?? -1;
    const nameValue = nodes[offset + nameIndex] ?? -1;
    const sizeValue = nodes[offset + selfSizeIndex] ?? 0;
    const typeName =
      typeof typeValue === "number" && typeNames[typeValue] !== undefined
        ? (typeNames[typeValue] as string)
        : `type_${String(typeValue)}`;
    const rawName =
      typeof nameValue === "number" && typeof strings[nameValue] === "string"
        ? (strings[nameValue] as string)
        : "";
    const className = rawName === "" ? typeName : `${typeName}:${rawName}`;
    const size = typeof sizeValue === "number" && sizeValue >= 0 ? sizeValue : 0;
    const current = counts.get(className) ?? { instances: 0, bytes: 0 };
    current.instances += 1;
    current.bytes += size;
    counts.set(className, current);
  }
  const rows = [...counts.entries()]
    .map(([className, value]) => ({
      className,
      instances: value.instances,
      bytes: value.bytes,
    }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 50);
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "CDP heap snapshot contained no type entries",
      ["Retry the snapshot on an idle process."],
    );
  }
  return {
    rows,
    totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    totalInstances: rows.reduce((sum, row) => sum + row.instances, 0),
    timestamp: new Date(),
  };
}

/** Re-export for test convenience */
export type { NodeCpuProfile };
