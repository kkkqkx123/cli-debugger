/**
 * Perf language matrix negative paths e2e
 *
 * One rejection case per runtime without toolchain dependencies.
 * Each case asserts the exact PerfError code so error-code drift fails
 * instead of passing silently. All cases finish in milliseconds.
 */

import { describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { PerfError, PerfErrorCode } from "../../../../src/perf/errors.js";

async function expectPerfCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PerfError);
    expect((error as PerfError).code).toBe(code);
    return;
  }
  expect.unreachable("expected PerfError was not thrown");
}

describe("perf language matrix negative paths", () => {
  it("rejects Go sampling for a JVM target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.go.cpu({ pid: 1, runtime: "jvm", source: "pid" }, { durationMs: 500 }),
      PerfErrorCode.InvalidTarget,
    );
  });

  it("rejects Python sampling for a JVM target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.python.dump({ pid: 1, runtime: "jvm", source: "pid" }),
      PerfErrorCode.InvalidTarget,
    );
  });

  it("rejects Node sampling for a Python target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.node.cdpCpuProfile(
        { pid: 1, runtime: "python", source: "pid" },
        { durationMs: 500 },
      ),
      PerfErrorCode.InvalidTarget,
    );
  });

  it("rejects JVM sampling for a Python target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.heap.summary({ pid: 1, runtime: "python", source: "pid" }),
      PerfErrorCode.TargetNotJvm,
    );
  });

  it("rejects Rust sampling for a Python target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.rust.cpu({ pid: 1, runtime: "python", source: "pid" }, { durationMs: 500 }),
      PerfErrorCode.InvalidTarget,
    );
  });

  it("rejects .NET sampling for a Python target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.dotnet.gc({ pid: 1, runtime: "python", source: "pid" }, { durationMs: 500 }),
      PerfErrorCode.InvalidTarget,
    );
  });

  it("rejects Ruby sampling for a Python target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.ruby.dump({ pid: 1, runtime: "python", source: "pid" }),
      PerfErrorCode.InvalidTarget,
    );
  });

  it("rejects PHP sampling for a Python target", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.php.dump({ pid: 1, runtime: "python", source: "pid" }),
      PerfErrorCode.InvalidTarget,
    );
  });

  it("reports missing py-spy through tool paths", async () => {
    const analyzer = createPerfAnalyzer({
      config: { toolPaths: { "py-spy": "/nonexistent-py-spy" } },
    });
    await expectPerfCode(
      analyzer.python.dump({ pid: 1, runtime: "python", source: "pid" }),
      PerfErrorCode.ToolNotFound,
    );
  });

  it("reports missing jinfo through tool paths", async () => {
    const analyzer = createPerfAnalyzer({
      config: { toolPaths: { jinfo: "/nonexistent-jinfo" } },
    });
    await expectPerfCode(
      analyzer.jvm.jinfo({ pid: 1, runtime: "jvm", source: "pid" }),
      PerfErrorCode.ToolNotFound,
    );
  });

  it("reports missing rbspy through tool paths", async () => {
    const analyzer = createPerfAnalyzer({
      config: { toolPaths: { rbspy: "/nonexistent-rbspy" } },
    });
    await expectPerfCode(
      analyzer.ruby.dump({ pid: 1, runtime: "ruby", source: "pid" }),
      PerfErrorCode.ToolNotFound,
    );
  });

  it("reports missing dotnet-counters through tool paths", async () => {
    const analyzer = createPerfAnalyzer({
      config: { toolPaths: { "dotnet-counters": "/nonexistent-dotnet-counters" } },
    });
    await expectPerfCode(
      analyzer.dotnet.gc({ pid: 1, runtime: "dotnet", source: "pid" }, { durationMs: 500 }),
      PerfErrorCode.ToolNotFound,
    );
  });

  it("rejects native wrap commands without a program", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(analyzer.native.cachegrind([]), PerfErrorCode.InvalidInput);
    await expectPerfCode(analyzer.native.helgrind([]), PerfErrorCode.InvalidInput);
  });

  it("rejects native symbolization for malformed addresses", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.native.symbolize(["not-an-address"], { binary: "/tmp/app" }),
      PerfErrorCode.InvalidInput,
    );
  });

  it("rejects gdb stack capture for an invalid PID", async () => {
    const analyzer = createPerfAnalyzer();
    await expectPerfCode(
      analyzer.native.gdbStack({ pid: -1, runtime: "native", source: "pid" }),
      PerfErrorCode.InvalidInput,
    );
  });

  it("reports missing gdb through tool paths", async () => {
    const analyzer = createPerfAnalyzer({
      config: { toolPaths: { gdb: "/nonexistent-gdb" } },
    });
    await expectPerfCode(
      analyzer.native.gdbStack({ pid: 1, runtime: "native", source: "pid" }),
      PerfErrorCode.ToolNotFound,
    );
  });
});
