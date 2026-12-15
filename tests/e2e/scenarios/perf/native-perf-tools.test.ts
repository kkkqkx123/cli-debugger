/**
 * Native perf export e2e (real toolchain)
 *
 * Exercises the new native perf capabilities against a real perf.data:
 *   - native.annotate     (perf annotate -l --symbol=main)
 *   - native.perf.script  (perf script folded and raw)
 *   - native.perf.trace   (perf trace timeline, degrades without tracefs)
 *
 * Skips when perf (or the kernel facility) is unavailable, matching the
 * project's "probe first, skip when missing" policy.
 */

import { afterAll, describe, it, expect } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPerfAnalyzer } from "../../../../src/perf/analysis/analyzer.js";
import { dispatchPerfCapability } from "../../../../src/perf/dispatch.js";
import { PerfError } from "../../../../src/perf/errors.js";
import type {
  AnnotateResult,
  ScriptExport,
  TraceTimeline,
} from "../../../../src/perf/types/index.js";

const FIXTURE_DIR = path.join(__dirname, "../../fixtures/native");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function hasTool(name: string): boolean {
  const result = spawnSync("which", [name], { encoding: "utf8" });
  return !result.error && result.status === 0;
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function compileFixture(sourceName: string, outputName: string): string | null {
  const binary = path.join(tempDir("perf-native-e2e-"), outputName);
  const result = spawnSync(
    "gcc",
    ["-g", "-O0", "-o", binary, path.join(FIXTURE_DIR, sourceName)],
    { encoding: "utf8", timeout: 120000 },
  );
  if (result.status !== 0) {
    return null;
  }
  return binary;
}

function tracefsAvailable(): boolean {
  return (
    fs.existsSync("/sys/kernel/tracing/events") ||
    fs.existsSync("/sys/kernel/debug/tracing/events")
  );
}

/** Record a fixture launched by perf itself (stable symbols for annotate). */
function recordCommand(binary: string): string | null {
  if (!hasTool("perf") || !hasTool("timeout")) {
    return null;
  }
  const dataFile = path.join(tempDir("perf-native-cmd-"), "perf.data");
  const result = spawnSync(
    "perf",
    [
      "record",
      "-e",
      "cycles:u",
      "-F",
      "99",
      "-g",
      "-o",
      dataFile,
      "--",
      "timeout",
      "2",
      binary,
    ],
    { encoding: "utf8", timeout: 60000 },
  );
  if (
    result.status !== 0 ||
    !fs.existsSync(dataFile) ||
    result.stderr.includes("(0 samples")
  ) {
    return null;
  }
  return dataFile;
}

/** Record one sampling window against an attached fixture. */
function recordAttached(binary: string): string | null {
  if (!hasTool("perf")) {
    return null;
  }
  const dataFile = path.join(tempDir("perf-native-data-"), "perf.data");
  const child = spawn(binary, [], { stdio: "ignore" });
  try {
    if (child.pid === undefined) {
      return null;
    }
    // Give the target a moment to enter its hot loop before attaching.
    spawnSync("sleep", ["0.3"]);
    const result = spawnSync(
      "perf",
      [
        "record",
        "-p",
        String(child.pid),
        "-F",
        "99",
        "-g",
        "-o",
        dataFile,
        "--",
        "sleep",
        "1",
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    if (
      result.status !== 0 ||
      !fs.existsSync(dataFile) ||
      result.stderr.includes("(0 samples")
    ) {
      return null;
    }
    return dataFile;
  } finally {
    child.kill("SIGKILL");
  }
}

describe("Native perf export capabilities (real toolchain)", () => {
  it("annotates the hottest instruction of one symbol", async () => {
    const binary = compileFixture("hot_loop.c", "hot_loop");
    if (binary === null) {
      return;
    }
    const dataFile = recordCommand(binary);
    if (dataFile === null) {
      return;
    }
    const analyzer = createPerfAnalyzer();
    const result = (await dispatchPerfCapability(
      analyzer,
      "native.annotate",
      undefined,
      { file: dataFile, symbol: "main" },
    )) as AnnotateResult;
    expect(result.tool).toBe("perf");
    expect(result.function).toBe("main");
    expect(result.sampleCount).toBeGreaterThan(0);
    expect(result.lines.length).toBeGreaterThan(0);
    expect(result.lines.some((line) => line.instruction !== undefined)).toBe(
      true,
    );
    expect(result.hotSpots.length).toBeGreaterThan(0);
  }, 120000);

  it("exports folded stacks consumable by flame rendering", async () => {
    const binary = compileFixture("busy_program.c", "busy_program");
    if (binary === null) {
      return;
    }
    const dataFile = recordAttached(binary);
    if (dataFile === null) {
      return;
    }
    const analyzer = createPerfAnalyzer();
    const result = (await dispatchPerfCapability(
      analyzer,
      "native.perf.script",
      undefined,
      { file: dataFile, scriptFormat: "folded" },
    )) as ScriptExport;
    expect(result.mode).toBe("folded");
    expect(result.foldedStacks.length).toBeGreaterThan(0);
    expect(result.foldedStacks.every((line) => / \d+$/.test(line))).toBe(true);
    expect(result.events).toBeUndefined();
  }, 120000);

  it("exports raw samples with stacks when requested", async () => {
    const binary = compileFixture("busy_program.c", "busy_program");
    if (binary === null) {
      return;
    }
    const dataFile = recordAttached(binary);
    if (dataFile === null) {
      return;
    }
    const analyzer = createPerfAnalyzer();
    const result = (await dispatchPerfCapability(
      analyzer,
      "native.perf.script",
      undefined,
      { file: dataFile, scriptFormat: "raw" },
    )) as ScriptExport;
    expect(result.mode).toBe("raw");
    expect(result.events?.length).toBeGreaterThan(0);
    expect(result.events?.[0]?.stack.length).toBeGreaterThan(0);
  }, 120000);

  it("replays the checked-in perf.data without sampling", async () => {
    if (!hasTool("perf")) {
      return;
    }
    const dataFile = path.join(
      __dirname,
      "../../fixtures/perf/perf-script.data",
    );
    if (!fs.existsSync(dataFile)) {
      return;
    }
    const analyzer = createPerfAnalyzer();
    const result = (await dispatchPerfCapability(
      analyzer,
      "native.perf.script",
      undefined,
      { file: dataFile, scriptFormat: "raw" },
    )) as ScriptExport;
    expect(result.eventCount).toBeGreaterThan(0);
    expect(result.sampleCount).toBe(result.eventCount);
    expect(result.events?.[0]?.stack.length).toBeGreaterThan(0);
  }, 60000);

  it("traces syscalls or degrades with a structured error", async () => {
    const binary = compileFixture("busy_program.c", "busy_program");
    if (binary === null) {
      return;
    }
    const child = spawn(binary, [], { stdio: "ignore" });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      const analyzer = createPerfAnalyzer();
      const target = {
        pid: child.pid ?? 0,
        runtime: "native" as const,
        source: "pid" as const,
      };
      try {
        const timeline = (await dispatchPerfCapability(
          analyzer,
          "native.perf.trace",
          target,
          { durationMs: 1000 },
        )) as TraceTimeline;
        expect(timeline.totalCalls).toBeGreaterThan(0);
      } catch (error) {
        // Restricted sandboxes have no tracefs mounted; the path must still
        // fail with a structured PerfError rather than crash.
        expect(error).toBeInstanceOf(PerfError);
        expect(tracefsAvailable()).toBe(false);
      }
    } finally {
      child.kill("SIGKILL");
    }
  }, 120000);
});