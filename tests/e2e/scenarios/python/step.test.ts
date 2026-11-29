/**
 * Python/debugpy Step E2E Tests
 *
 * Scenario: user steps through code and verifies the location advances.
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

describe("Python Step E2E", () => {
  it("should advance the location with step-over", async () => {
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
    // Stop right before x = 10; the target runs to the breakpoint on its own
    await client.setBreakpoint(`${source}:43`);
    const stopped = await client.waitForStopEvent(30000);
    expect(stopped).not.toBeNull();

    const threads = await client.threads();
    const threadId = threads[0]!.id;
    const frames0 = await client.stack(threadId);
    expect(frames0[0]!.line).toBe(43);

    // Step over: location must advance
    await client.stepOver(threadId);
    const event = await client.waitForStopEvent(30000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("step");

    const frames1 = await client.stack(threadId);
    expect(frames1[0]!.line).toBeGreaterThan(frames0[0]!.line);
    await client.resume();
  });

  it("should step into a function call with step-into", async () => {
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
    // Stop right before s = add(x, y)
    await client.setBreakpoint(`${source}:45`);
    await client.waitForStopEvent(30000);

    const threads = await client.threads();
    const threadId = threads[0]!.id;
    await client.stepInto(threadId);
    const event = await client.waitForStopEvent(30000);
    expect(event).not.toBeNull();

    const frames = await client.stack(threadId);
    expect(frames[0]!.method).toContain("add");
    await client.resume();
  });
});
