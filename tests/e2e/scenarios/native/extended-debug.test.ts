/**
 * Extended debug E2E for native binaries (LLDB)
 *
 * Covers watchpoints, memory read/write, disassembly and instruction-level
 * stepping against a real gcc-built fixture. Scenarios skip gracefully when
 * the LLDB toolchain (lldb binary + Python lldb module) is unavailable.
 */

import path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { LLDBClient } from "../../../../src/protocol/lldb/client.js";
import {
  checkNativeAvailable,
  compileWatchProgram,
  FIXTURE_DIR,
} from "../../fixtures/native-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";

describe("Extended Debug E2E (native/lldb)", () => {
  let client: LLDBClient | null = null;
  let nativeAvailable = false;
  let binary: string | null = null;

  beforeAll(async () => {
    nativeAvailable = await checkNativeAvailable();
    if (!nativeAvailable) {
      console.log("Native LLDB toolchain is not available, skipping extended native E2E tests");
      return;
    }
    binary = await compileWatchProgram();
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

  function configFor(target: string): DebugConfig {
    return {
      protocol: "lldb",
      target,
      timeout: 30000,
      stopAtEntry: true,
    } as unknown as DebugConfig;
  }

  /** Drain the entry stop, break at main and resume until it is hit */
  async function stopAtMain(instance: LLDBClient): Promise<string> {
    const entry = await instance.waitForEvent(30000);
    expect(entry).not.toBeNull();

    await instance.setBreakpoint("main");
    await instance.resume();
    const event = await instance.waitForEvent(30000);
    expect(event).not.toBeNull();
    const threadId = event?.threadId ?? "";
    expect(threadId).not.toBe("");
    return threadId;
  }

  it("reads and writes process memory", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    client = new LLDBClient(configFor(binary));
    await client.connect();
    const tid = await stopAtMain(client);

    const addressEval = await client.eval("&g_counter", tid, 0);
    expect(addressEval.error ?? "").toBe("");
    const address = Number(addressEval.value as number | string);
    expect(Number.isFinite(address)).toBe(true);
    expect(address).toBeGreaterThan(0);

    const before = await client.readMemory({ address, size: 4 });
    expect(before.bytesRead).toBe(4);

    const written = await client.writeMemory({ address, data: "2a000000", format: "hex" });
    expect(written.bytesWritten).toBe(4);

    const after = await client.readMemory({ address, size: 4 });
    expect(after.hex).toBe("2a000000");
  }, 60000);

  it("disassembles instructions and steps a single instruction", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    client = new LLDBClient(configFor(binary));
    await client.connect();
    const tid = await stopAtMain(client);

    const instructions = await client.disassemble({ threadId: tid, frameIndex: 0, count: 5 });
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions[0]!.mnemonic.length).toBeGreaterThan(0);

    await client.stepInstruction(tid, { count: 1 });
    const frames = await client.stack(tid);
    expect(frames.length).toBeGreaterThan(0);
  }, 60000);

  it("fires a watchpoint when the watched variable is written", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    client = new LLDBClient(configFor(binary));
    await client.connect();
    const tid = await stopAtMain(client);

    const addressEval = await client.eval("&g_counter", tid, 0);
    const address = Number(addressEval.value as number | string);
    expect(address).toBeGreaterThan(0);

    const watchpoint = await client.setWatchpoint({ address, size: 4, write: true });
    expect(watchpoint.id.length).toBeGreaterThan(0);
    const listed = await client.watchpoints();
    expect(listed.some((point) => point.id === watchpoint.id)).toBe(true);

    await client.resume();
    const event = await client.waitForEvent(30000);
    expect(event).not.toBeNull();

    const threads = await client.threads();
    expect(threads.some((thread) => thread.status === "watchpoint")).toBe(true);

    await client.removeWatchpoint(watchpoint.id);
    const remaining = await client.watchpoints();
    expect(remaining.some((point) => point.id === watchpoint.id)).toBe(false);
  }, 60000);

  it("writes a general-purpose register", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    client = new LLDBClient(configFor(binary));
    await client.connect();
    const tid = await stopAtMain(client);

    const sets = await client.registers(tid, 0);
    let target: { name: string } | undefined;
    for (const set of sets) {
      for (const reg of set.registers) {
        if (/^(x\d+|r\d+)$/.test(reg.name)) {
          target = reg;
          break;
        }
      }
      if (target !== undefined) break;
    }
    expect(target).toBeDefined();

    const result = await client.writeRegister({
      name: target!.name,
      value: "0",
      threadId: tid,
      frameIndex: 0,
    });
    expect(result.name).toBe(target!.name);
  }, 60000);

  it("applies a signal handling policy", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    client = new LLDBClient(configFor(binary));
    await client.connect();
    await stopAtMain(client);

    const result = await client.signalPolicy({ signal: "SIGINT", action: "ignore" });
    expect(result).toEqual({ signal: "SIGINT", action: "ignore" });
  }, 60000);

  it("saves a core file", async () => {
    if (!nativeAvailable || binary === null) {
      return;
    }
    client = new LLDBClient(configFor(binary));
    await client.connect();
    await stopAtMain(client);

    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "native-core-"));
    const corePath = path.join(dir, "core.dump");
    try {
      try {
        const result = await client.saveCore(corePath);
        expect(result.success).toBe(true);
        expect(fs.existsSync(corePath)).toBe(true);
      } catch (error) {
        // Some LLDB builds/containers ship no core-saving ObjectFile plugin.
        // The capability must still degrade with a structured error mentioning
        // the core, never crash the bridge.
        expect(error).toBeInstanceOf(Error);
        expect(String((error as Error).message).toLowerCase()).toContain("core");
      }
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});
