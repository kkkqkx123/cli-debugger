/**
 * Python/debugpy Breakpoint E2E Tests
 *
 * Scenario: user sets a line breakpoint, continues execution, and the
 * debugger stops on the breakpoint.
 *
 * Prerequisites:
 * - Python 3.x installed
 * - debugpy installed (`pip install debugpy`)
 */

import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { DebugPyClient } from "../../../../src/protocol/index.js";
import * as path from "node:path";
import {
  checkPythonAvailable,
  checkDebugPyAvailable,
  launchSimpleProgram,
  terminatePython,
} from "../../fixtures/python-launch.js";
import type { LaunchedPython } from "../../fixtures/python-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";

let pyAvail = false;
let dpAvail = false;

beforeAll(async () => {
  pyAvail = await checkPythonAvailable();
  dpAvail = await checkDebugPyAvailable();
});

let pyProc: LaunchedPython | null = null;
let client: DebugPyClient | null = null;

afterEach(async () => {
  if (client) {
    await client.close().catch(() => {});
    client = null;
  }
  if (pyProc) {
    await terminatePython(pyProc).catch(() => {});
    pyProc = null;
  }
});

const FIXTURE_DIR = path.join(__dirname, "..", "..", "fixtures", "python");

describe("Python Breakpoint E2E", () => {
  it("should stop on a line breakpoint", async () => {
    if (!pyAvail || !dpAvail) return;
    pyProc = await launchSimpleProgram();
    client = new DebugPyClient({
      protocol: "py-debug",
      host: "127.0.0.1",
      port: pyProc.debugPort,
      timeout: 20000,
    });
    await client.connect();

    const source = path.join(FIXTURE_DIR, "simple_program.py");
    // Break after x/y assignment, before the add() call
    const bpId = await client.setBreakpoint(`${source}:45`);
    expect(bpId).toBeDefined();

    // debugpy starts the target after configurationDone; it runs to the
    // breakpoint on its own — no explicit resume is needed.
    const event = await client.waitForStopEvent(30000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("breakpoint");

    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);
    const frames = await client.stack(threads[0]!.id);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]!.location).toBe(source);
    expect(frames[0]!.line).toBe(45);

    await client.removeBreakpoint(bpId);
    const remaining = await client.breakpoints();
    expect(remaining.length).toBe(0);
    await client.resume();
  });

  it("should support hit counts via hitCondition", async () => {
    if (!pyAvail || !dpAvail) return;
    pyProc = await launchSimpleProgram();
    client = new DebugPyClient({
      protocol: "py-debug",
      host: "127.0.0.1",
      port: pyProc.debugPort,
      timeout: 20000,
    });
    await client.connect();

    const source = path.join(FIXTURE_DIR, "simple_program.py");
    // Stop on the 1st hit of a line executed once: "=1" maps to the first hit
    const bpId = await client.setBreakpoint(`${source}:46`, undefined, "line", 1);
    expect(bpId).toBeDefined();

    const event = await client.waitForStopEvent(30000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("breakpoint");

    const threads = await client.threads();
    const frames = await client.stack(threads[0]!.id);
    expect(frames[0]!.line).toBe(46);
    await client.resume();
  });
});
