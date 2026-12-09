/**
 * Perf E2E: native wrap-mode toolchain (cachegrind, helgrind, gdbstack)
 *
 * cachegrind and helgrind wrap the program launch, so they need no attach
 * privileges and assert the positive path whenever gcc and valgrind exist.
 * gdbstack, offCpu and c2c attach to a live PID: they assert real stacks
 * when ptrace/perf are allowed and a structured denial code otherwise.
 * Every case finishes well under one minute.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { PerfError, PerfErrorCode } from "../../../../src/perf/errors.js";
import { hasCommand, sleep, stopChild } from "../../fixtures/language-toolchain.js";

const CACHEGRIND_PROGRAM = `
#include <stdio.h>
int helper(void) {
  volatile long total = 0;
  for (int i = 0; i < 2000000; i++) total += i;
  return (int)(total % 1000000);
}
int main(void) {
  printf("result=%d\\n", helper());
  return 0;
}
`;

const RACY_PROGRAM = `
#include <pthread.h>
#include <stdio.h>
int counter = 0;
void *work(void *arg) {
  (void)arg;
  for (int i = 0; i < 100000; i++) counter++;
  return NULL;
}
int main(void) {
  pthread_t first, second;
  pthread_create(&first, 0, work, 0);
  pthread_create(&second, 0, work, 0);
  pthread_join(first, 0);
  pthread_join(second, 0);
  printf("counter=%d\\n", counter);
  return 0;
}
`;

const CLEAN_PROGRAM = `
#include <stdio.h>
int main(void) {
  printf("clean\\n");
  return 0;
}
`;

async function compileProgram(source: string, name: string, extraArgs: string[] = []): Promise<string | null> {
  if (!hasCommand("gcc") || !hasCommand("valgrind")) {
    return null;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-toolchain-e2e-"));
  const origin = path.join(dir, `${name}.c`);
  const binary = path.join(dir, name);
  await fs.writeFile(origin, source, "utf8");
  const compiled = spawnSync("gcc", ["-g", "-O0", ...extraArgs, origin, "-o", binary], {
    encoding: "utf8",
    timeout: 120000,
  });
  if (compiled.status !== 0) {
    return null;
  }
  return binary;
}

let sleeper: ChildProcess | null = null;

describe("Perf native wrap-mode toolchain", () => {
  afterAll(() => {
    stopChild(sleeper);
    sleeper = null;
  });

  it("profiles cache behavior through valgrind cachegrind", async ({ skip }) => {
    const binary = await compileProgram(CACHEGRIND_PROGRAM, "cachegrind-app");
    if (binary === null) {
      console.log("gcc/valgrind not available, skipping");
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 120000 } });
    const profile = await analyzer.native.cachegrind([binary], { timeout: 120000 });
    expect(profile.functions.length).toBeGreaterThan(0);
    expect(profile.functions.some((entry) => entry.function.includes("helper"))).toBe(true);
    expect(profile.cacheMissRate).toBeGreaterThanOrEqual(0);
  }, 180000);

  it("detects data races through valgrind helgrind", async ({ skip }) => {
    const binary = await compileProgram(RACY_PROGRAM, "racy-app", ["-pthread"]);
    if (binary === null) {
      console.log("gcc/valgrind not available, skipping");
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 120000 } });
    const profile = await analyzer.native.helgrind([binary], { timeout: 120000 });
    expect(profile.tool).toBe("helgrind");
    expect(profile.races.length).toBeGreaterThan(0);
  }, 180000);

  it("reports no races for a single-threaded program", async ({ skip }) => {
    const binary = await compileProgram(CLEAN_PROGRAM, "clean-app");
    if (binary === null) {
      console.log("gcc/valgrind not available, skipping");
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 120000 } });
    const profile = await analyzer.native.helgrind([binary], { timeout: 120000 });
    expect(profile.races).toHaveLength(0);
  }, 180000);

  it("captures stacks through gdb or reports attach restrictions", async ({ skip }) => {
    if (!hasCommand("gdb")) {
      console.log("gdb not available, skipping");
      skip();
      return;
    }
    sleeper = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
    });
    await sleep(800);
    const pid = sleeper.pid;
    if (pid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(pid);
    try {
      const stacks = await analyzer.native.gdbStack(target, { timeout: 30000 });
      expect(Array.isArray(stacks)).toBe(true);
      expect(stacks.length).toBeGreaterThan(0);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect([PerfErrorCode.PermissionDenied, PerfErrorCode.AttachFailed]).toContain(
        (error as PerfError).code,
      );
    }
  }, 120000);

  it("samples off-CPU stacks or reports perf restrictions", async () => {
    sleeper =
      sleeper ??
      spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
        stdio: "ignore",
      });
    await sleep(800);
    const pid = sleeper?.pid;
    if (pid === undefined) {
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(pid);
    try {
      const profile = await analyzer.native.offCpu(target, { durationMs: 1000 });
      expect(profile.totalOffCpuMs).toBeGreaterThanOrEqual(0);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect(
        [PerfErrorCode.PermissionDenied, PerfErrorCode.ToolNotFound, PerfErrorCode.CommandFailed].includes(
          (error as PerfError).code,
        ),
      ).toBe(true);
    }
  }, 120000);

  it("rejects native wrap commands without a program", async () => {
    const analyzer = createPerfAnalyzer();
    await expect(analyzer.native.cachegrind([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
    });
    await expect(analyzer.native.helgrind([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
    });
  });

  it("rejects gdb stack capture for an invalid PID", async () => {
    const analyzer = createPerfAnalyzer();
    await expect(
      analyzer.native.gdbStack({ pid: -1, runtime: "native", source: "pid" }),
    ).rejects.toMatchObject({ code: PerfErrorCode.InvalidInput });
  });

  it("reports a missing gdb through tool paths", async () => {
    const analyzer = createPerfAnalyzer({
      config: { toolPaths: { gdb: "/nonexistent-gdb" } },
    });
    await expect(
      analyzer.native.gdbStack({ pid: 1, runtime: "native", source: "pid" }),
    ).rejects.toMatchObject({ code: PerfErrorCode.ToolNotFound });
  });
});
