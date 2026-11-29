/**
 * Tests for protocol perf target hints (Phase 0.5)
 */

import { describe, expect, it } from "vitest";
import { DlvClient } from "../../protocol/dlv/client.js";
import { JDWPClient } from "../../protocol/jdwp/client.js";
import { JsDebugClient } from "../../protocol/js-debug/client.js";
import { LLDBClient } from "../../protocol/lldb/client.js";
import { DebugPyClient } from "../../protocol/py-debug/client.js";
import { supportsPerf } from "../capability.js";

const base = {
  host: "127.0.0.1",
  timeout: 1000,
} as const;

describe("protocol perf hints", () => {
  it("JDWP exposes a JVM port hint", async () => {
    const client = new JDWPClient({ protocol: "jdwp", ...base, port: 5005 });
    expect(supportsPerf(client)).toBe(true);
    await expect(client.resolvePerfTargetHint()).resolves.toMatchObject({
      port: 5005,
      runtime: "jvm",
      source: "port",
    });
  });

  it("JsDebug exposes the inspector port", async () => {
    const client = new JsDebugClient({
      protocol: "js-debug",
      ...base,
      port: 9229,
    });
    expect(supportsPerf(client)).toBe(true);
    await expect(client.resolvePerfTargetHint()).resolves.toMatchObject({
      cdpPort: 9229,
      runtime: "js",
      source: "endpoint",
    });
  });

  it("LLDB exposes the target name before launch", async () => {
    const client = new LLDBClient({
      protocol: "lldb",
      ...base,
      port: 12345,
      target: "/bin/ls",
    });
    expect(supportsPerf(client)).toBe(true);
    await expect(client.resolvePerfTargetHint()).resolves.toMatchObject({
      name: "ls",
      runtime: "native",
      source: "name",
    });
  });

  it("DebugPy reports support but no hint before a process event", async () => {
    const client = new DebugPyClient({
      protocol: "py-debug",
      ...base,
      port: 5678,
    });
    expect(supportsPerf(client)).toBe(true);
    await expect(client.resolvePerfTargetHint()).resolves.toBeNull();
  });

  it("Dlv reports support", () => {
    const client = new DlvClient({
      protocol: "dlv",
      ...base,
      port: 2345,
    });
    expect(supportsPerf(client)).toBe(true);
    expect(client.supportsPerf()).toBe(true);
  });
});