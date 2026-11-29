/**
 * Python/debugpy Exception E2E Tests
 *
 * Scenario: user enables uncaught exception breakpoints, the program raises,
 * and the debugger stops with exception details.
 *
 * Prerequisites:
 * - Python 3.x installed
 * - debugpy installed (`pip install debugpy`)
 */

import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { DebugPyClient } from "../../../../src/protocol/index.js";
import {
  checkPythonAvailable,
  checkDebugPyAvailable,
  launchExceptionsProgram,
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

describe("Python Exception E2E", () => {
  it("should stop on an uncaught exception and report exception info", async () => {
    if (!pyAvail || !dpAvail) return;
    pyProc = await launchExceptionsProgram();
    client = new DebugPyClient({
      protocol: "py-debug",
      host: "127.0.0.1",
      port: pyProc.debugPort,
      timeout: 20000,
    });
    await client.connect();

    // Enable the uncaught exception filter (resolved against the adapter's
    // advertised filters).
    const bpId = await client.setBreakpoint("exception", undefined, "exception");
    expect(bpId).toBeDefined();

    // The uncaught exception fires ~2s after the target starts; no explicit
    // resume is needed (a continue on a running target would drop the
    // adapter's stopped event).
    const event = await client.waitForStopEvent(30000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("exception");

    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);

    const info = await client.exceptionInfo(threads[0]!.id);
    expect(info.description).toContain("boom");
    await client.resume();
  });
});
