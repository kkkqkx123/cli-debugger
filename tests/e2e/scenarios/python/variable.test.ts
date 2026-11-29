/**
 * Python/debugpy Variable Inspection E2E Tests
 *
 * Scenario: user inspects locals and nested data at a breakpoint.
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

describe("Python Variable E2E", () => {
  it("should list locals at a breakpoint", async () => {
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
    // Break inside process_data after total/count are computed; the target
    // runs to the breakpoint on its own after configurationDone.
    await client.setBreakpoint(`${source}:31`);
    const event = await client.waitForStopEvent(30000);
    expect(event).not.toBeNull();

    const threads = await client.threads();
    const locals = await client.locals(threads[0]!.id, 0);
    const names = locals.map((v) => v.name);
    expect(names).toContain("data");
    expect(names).toContain("total");
    expect(names).toContain("count");

    const total = locals.find((v) => v.name === "total");
    expect(total).toBeDefined();
    expect(String(total!.value)).toContain("15");

    await client.resume();
  });

  it("should evaluate an expression in the stopped context", async () => {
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
    // Break at s = add(x, y): x and y are both assigned by then
    await client.setBreakpoint(`${source}:45`);
    await client.waitForStopEvent(30000);

    const threads = await client.threads();
    const result = await client.eval("x + y", threads[0]!.id, 0);
    expect(result.value).not.toBeNull();
    expect(String(result.value)).toContain("30");

    await client.resume();
  });
});
