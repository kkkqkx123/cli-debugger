/**
 * Tests for the local command runner
 */

import process from "node:process";
import { describe, expect, it } from "vitest";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";

const node = process.execPath;

describe("LocalCommandRunner", () => {
  it("runs a command and captures output", async () => {
    const runner = new LocalCommandRunner();
    const result = await runner.run(node, ["-p", "1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("1");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects shell metacharacters by default", async () => {
    const runner = new LocalCommandRunner();
    await expect(runner.run(node, ["-p", "1;2"])).rejects.toBeInstanceOf(
      PerfError,
    );
  });

  it("allows script arguments when rawArgs is set", async () => {
    const runner = new LocalCommandRunner();
    const result = await runner.run(node, ["-e", "process.stdout.write('ok')"], {
      rawArgs: true,
    });
    expect(result.stdout).toBe("ok");
  });

  it("times out long-running commands", async () => {
    const runner = new LocalCommandRunner();
    await expect(
      runner.run(node, ["-e", "setTimeout(() => {}, 10000)"], {
        rawArgs: true,
        timeout: 50,
      }),
    ).rejects.toMatchObject({ code: PerfErrorCode.CommandTimeout });
  });

  it("truncates output above maxOutputBytes", async () => {
    const runner = new LocalCommandRunner();
    const result = await runner.run(
      node,
      ["-e", "process.stdout.write('a'.repeat(10000))"],
      { rawArgs: true, maxOutputBytes: 100, timeout: 5000 },
    );
    expect(result.truncated).toBe(true);
  });
});