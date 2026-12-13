/**
 * Protocol-level E2E for the Ruby debug adapter (hosted).
 *
 * Requires ruby with the debug.gem CLI (`rdbg`) or an explicit
 * DEBUGGER_E2E_RUBY_ADAPTER launch command. Skips gracefully when the
 * toolchain is missing.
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
  it("attaches through a hosted rdbg adapter and inspects threads", async () => {
    const script = await writeTempFile("ruby-e2e-", "app.rb", SCRIPT);
    const port = 4832;
    const client = new RubyClient({
      protocol: "ruby",
      host: "127.0.0.1",
      port,
      timeout: 30000,
      adapterHosting: {
        command: [...ADAPTER_COMMAND!, "ruby", script],
        port,
        waitFor: 20000,
      },
    } as unknown as DebugConfig);
    try {
      await client.connect();
      expect(client.isConnected()).toBe(true);

      const threads = await client.threads();
      expect(threads.length).toBeGreaterThan(0);
      const threadId = threads[0]?.id ?? "";
      const frames = await client.stack(threadId);
      expect(frames.length).toBeGreaterThan(0);

      const version = await client.version();
      expect(version.runtimeName).toBe("ruby");
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 90000);
});
