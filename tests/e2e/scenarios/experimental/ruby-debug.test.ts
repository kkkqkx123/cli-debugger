/**
 * Protocol-level E2E for the Ruby debug adapter (hosted).
 *
 * Requires ruby with the debug.gem CLI (`rdbg`) or an explicit
 * DEBUGGER_E2E_RUBY_ADAPTER launch command. Skips gracefully when the
 * toolchain is missing.
 *
 * Covers attach, stack inspection and the breakpoint/locals loop: rdbg
 * suspends the target on attach, so the breakpoint is installed before
 * the script resumes execution.
 */

import { describe, expect, it } from "vitest";
import { RubyClient } from "../../../../src/protocol/ruby/client.js";
import {
  adapterCommandFromEnv,
  hasCommand,
  writeTempFile,
} from "../../fixtures/dap-hosting.js";
import type { DebugConfig } from "../../../../src/types/config.js";

const ADAPTER_COMMAND =
  adapterCommandFromEnv("DEBUGGER_E2E_RUBY_ADAPTER") ??
  (hasCommand("rdbg")
    ? ["rdbg", "--open", "--port", "{port}", "--"]
    : null);
const RUNNABLE = ADAPTER_COMMAND !== null && hasCommand("ruby");

// 1-based source line of `total = add(total, i)` inside the loop body.
const LOOP_LINE = 7;

const SCRIPT = [
  "def add(left, right)",
  "  left + right",
  "end",
  "",
  "total = 0",
  "(1..10).each do |i|",
  "  total = add(total, i)",
  "  puts total",
  "end",
  "sleep(5)",
].join("\n");

describe.skipIf(!RUNNABLE)("Experimental protocol E2E (ruby, hosted adapter)", () => {
  it("attaches through a hosted rdbg adapter and drives the breakpoint loop", async () => {
    const script = await writeTempFile("ruby-e2e-", "app.rb", SCRIPT);
    const port = 4832;
    const client = new RubyClient({
      protocol: "ruby",
      host: "127.0.0.1",
      port,
      timeout: 30000,
      adapterHosting: {
        // rdbg treats a "ruby" token after "--" as a script argument, so
        // pass the script path directly and let rdbg pick the interpreter.
        // Without RUBY_DEBUG_LOCAL_FS_MAP the rdbg DAP server rejects all
        // path-based breakpoints in --open mode.
        command: [...ADAPTER_COMMAND!, script],
        port,
        waitFor: 20000,
        env: { RUBY_DEBUG_LOCAL_FS_MAP: "/:/" },
      },
    } as unknown as DebugConfig);
    try {
      await client.connect();
      expect(client.isConnected()).toBe(true);

      // rdbg suspends the target on attach: stack inspection works
      // immediately and version reporting stays intact.
      const threads = await client.threads();
      expect(threads.length).toBeGreaterThan(0);
      const threadId = threads[0]!.id;
      const frames = await client.stack(threadId);
      expect(frames.length).toBeGreaterThan(0);

      const version = await client.version();
      expect(version.runtimeName).toBe("ruby");

      // Install the breakpoint while the target is suspended.
      const breakpointId = await client.setBreakpoint(`${script}:${LOOP_LINE}`);
      expect(breakpointId).toBeTruthy();

      // Resume and wait for the breakpoint stop inside the loop.
      const stopPromise = client.waitForStopEvent(30000);
      await client.resume(threadId);
      const stopEvent = await stopPromise;
      expect(stopEvent).not.toBeNull();

      const stopFrames = await client.stack(threadId);
      expect(stopFrames.length).toBeGreaterThan(0);
      const locals = await client.locals(threadId, 0);
      expect(locals.length).toBeGreaterThan(0);
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 90000);
});
