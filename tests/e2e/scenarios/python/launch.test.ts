/**
 * Python/debugpy Managed Launch E2E Tests
 *
 * Scenario: the full daemon-managed launch path for debugpy —
 * launchTarget() spawns `python -m debugpy --listen ... --wait-for-client`
 * as a daemon-owned child, waits for the debug endpoint, and the client
 * attaches. Target output is captured by the managed target controller.
 *
 * Prerequisites:
 * - Python 3.x installed
 * - debugpy installed (`pip install debugpy`)
 */

import { describe, it, expect, afterEach, beforeAll } from "vitest";
import * as path from "node:path";
import { launchTarget } from "../../../../src/daemon/launch.js";
import { createClient } from "../../../../src/protocol/index.js";
import { checkPythonAvailable, checkDebugPyAvailable } from "../../fixtures/python-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";
import type { TargetController } from "../../../../src/daemon/backend.js";

let pyAvail = false;
let dpAvail = false;

beforeAll(async () => {
  pyAvail = await checkPythonAvailable();
  dpAvail = await checkDebugPyAvailable();
});

let target: TargetController | null = null;

afterEach(async () => {
  if (target) {
    await target.stop().catch(() => {});
    target = null;
  }
});

const FIXTURE_DIR = path.join(__dirname, "..", "..", "fixtures", "python");

describe("Python Managed Launch E2E", () => {
  it("should launch via debugpy, attach, observe output, and stop", async () => {
    if (!pyAvail || !dpAvail) return;
    const debugPort = 5680 + Math.floor(Math.random() * 900);
    const config: DebugConfig = {
      protocol: "py-debug",
      host: "127.0.0.1",
      port: debugPort,
      timeout: 30000,
      program: path.join(FIXTURE_DIR, "simple_program.py"),
      cwd: FIXTURE_DIR,
    };

    target = await launchTarget(config);
    expect(target).not.toBeNull();
    expect(target!.managed).toBe(true);

    const client = await createClient(config);
    expect(client.isConnected()).toBe(true);

    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);

    // The target starts running after configurationDone; its stdout should
    // be captured by the managed target.
    await new Promise((r) => setTimeout(r, 2500));
    const output = target!.drainOutput?.() ?? [];
    const allText = output.map((l) => l.text).join("\n");
    expect(allText).toContain("Python simple_program started");

    await client.close();
  });

  it("should fail with a clear error when debugpy is missing", async () => {
    if (!pyAvail) return;
    const config: DebugConfig = {
      protocol: "py-debug",
      host: "127.0.0.1",
      port: 5678 + Math.floor(Math.random() * 900),
      timeout: 10000,
      program: path.join(FIXTURE_DIR, "simple_program.py"),
      pythonPath: "/nonexistent/python",
    };

    let err: unknown;
    try {
      await launchTarget(config);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("debugpy");
    expect((err as { code?: string }).code).toBe("adapter_missing");
  });
});
