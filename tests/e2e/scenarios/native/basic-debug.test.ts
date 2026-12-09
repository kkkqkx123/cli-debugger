/**
 * Basic debug E2E tests for native binaries
 *
 * Drives LLDBClient in launch mode (the target starts as a traced child,
 * so no ptrace privileges are needed) against a real gcc-built fixture.
 * Skips gracefully when gcc, lldb or the Python lldb module is missing.
 */

import path from "node:path";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { LLDBClient } from "../../../../src/protocol/lldb/client.js";
import {
  checkNativeAvailable,
  compileSimpleProgram,
  FIXTURE_DIR,
} from "../../fixtures/native-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";

describe("Basic Debug E2E (native/lldb)", () => {
  let client: LLDBClient | null = null;
  let nativeAvailable = false;
  let binary: string | null = null;

  beforeAll(async () => {
    nativeAvailable = await checkNativeAvailable();
    if (!nativeAvailable) {
      console.log("Native LLDB toolchain is not available, skipping native E2E tests");
      return;
    }
    binary = await compileSimpleProgram();
    if (binary === null) {
      nativeAvailable = false;
    }
  });

  afterEach(async () => {
    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors
      }
      client = null;
    }
  });

  function configFor(target: string, extra: Record<string, unknown> = {}): DebugConfig {
    return {
      protocol: "lldb",
      target,
      timeout: 30000,
      ...extra,
    } as unknown as DebugConfig;
  }

  it("launches a native binary and reports threads and stacks", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    client = new LLDBClient(configFor(binary, { stopAtEntry: true }));
    await client.connect();
    expect(client.isConnected()).toBe(true);

    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);
    const threadId = threads[0]?.id ?? "";
    expect(threadId).not.toBe("");

    const frames = await client.stack(threadId);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]?.method.length).toBeGreaterThan(0);

    const version = await client.version();
    expect(version.runtimeName).toBe("lldb");
  });

  it("hits a file:line breakpoint and inspects locals", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    const source = path.join(FIXTURE_DIR, "simple_program.c");
    client = new LLDBClient(configFor(binary, { stopAtEntry: true }));
    await client.connect();

    // Drain the entry-stop event queued by the stop-at-entry launch so the
    // next wait observes the breakpoint instead of the stale launch stop.
    const entry = await client.waitForEvent(30000);
    expect(entry).not.toBeNull();

    const bpId = await client.setBreakpoint(`${source}:15`);
    expect(bpId.length).toBeGreaterThan(0);
    const listed = await client.breakpoints();
    expect(listed.length).toBe(1);

    await client.resume();
    const event = await client.waitForEvent(30000);
    expect(event).not.toBeNull();
    expect(event?.type).toBe("breakpoint");
    const stoppedThread = event?.threadId ?? "";
    expect(stoppedThread).not.toBe("");

    const frames = await client.stack(stoppedThread);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]?.method).toContain("main");

    const locals = await client.locals(stoppedThread, 0);
    const names = locals.map((entry) => entry.name);
    expect(names.some((name) => name === "total" || name === "round")).toBe(true);

    const evaluated = await client.eval("total", stoppedThread, 0);
    expect(evaluated.error ?? "").toBe("");
  });

  it("rejects a missing target without connecting", () => {
    expect(
      () =>
        new LLDBClient({
          protocol: "lldb",
          timeout: 30000,
        } as unknown as DebugConfig),
    ).toThrow();
  });

  it("rejects a nonexistent binary on connect", async () => {
    if (!nativeAvailable) {
      return;
    }
    const bad = new LLDBClient(configFor("/nonexistent-native-binary-12345"));
    await expect(bad.connect()).rejects.toThrow();
  });

  it("reports attach denial as a connection error", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    // Arbitrary PIDs are not descendants of the bridge process, so the
    // kernel denies the attach under Yama scope >= 1. The bridge must
    // surface ATTACH_FAILED as a connection error, not an internal bug.
    const denied = new LLDBClient(
      configFor(binary, { attachPid: 2147483647 }),
    );
    await expect(denied.connect()).rejects.toMatchObject({
      type: "connection",
    });
  });
});
