/**
 * Perf E2E: native thread.dump / thread.hang (Phase 5 native semantics)
 *
 * Compiles a small sleeping C program, then runs the two capabilities through
 * the dispatcher against a live native target. The dump path uses eu-stack
 * (with a pstack/gstack fallback) so the assertions exercise real stack data;
 * the scenario skips when neither gcc nor a stack tool is available.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { dispatchPerfCapability } from "../../../../src/perf/dispatch.js";
import { hasCommand, sleep, stopChild } from "../../fixtures/language-toolchain.js";
import type { HangAnalysisResult, ThreadDump } from "../../../../src/perf/types/index.js";

const PROGRAM = `
#include <unistd.h>
int main(void) {
  for (;;) {
    sleep(1);
  }
  return 0;
}
`;

let child: ChildProcess | null = null;

async function compileSleeper(): Promise<string | null> {
  if (!hasCommand("gcc")) {
    return null;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-thread-e2e-"));
  const source = path.join(dir, "sleeper.c");
  const binary = path.join(dir, "sleeper");
  await fs.writeFile(source, PROGRAM, "utf8");
  const compiled = spawnSync("gcc", ["-g", "-O0", source, "-o", binary], {
    encoding: "utf8",
    timeout: 120000,
  });
  return compiled.status === 0 ? binary : null;
}

describe("Perf native thread dump/hang (eu-stack)", () => {
  afterAll(() => {
    stopChild(child);
    child = null;
  });

  it("dumps and triages a live native process", async ({ skip }) => {
    const hasStackTool =
      hasCommand("eu-stack") || hasCommand("pstack") || hasCommand("gstack");
    if (!hasStackTool) {
      console.log("eu-stack/pstack/gstack not available, skipping");
      skip();
      return;
    }
    const binary = await compileSleeper();
    if (binary === null) {
      console.log("gcc not available, skipping");
      skip();
      return;
    }
    child = spawn(binary, [], { stdio: "ignore" });
    await sleep(800);
    const pid = child.pid;
    if (pid === undefined) {
      skip();
      return;
    }

    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = { pid, runtime: "native", source: "pid" } as never;

    const dump = (await dispatchPerfCapability(
      analyzer,
      "thread.dump",
      target,
    )) as ThreadDump;
    expect(dump.threads.length).toBeGreaterThan(0);
    expect(dump.threads[0]?.frames.length).toBeGreaterThan(0);

    const hang = (await dispatchPerfCapability(analyzer, "thread.hang", target, {
      samples: 2,
      intervalMs: 100,
    })) as HangAnalysisResult;
    expect(Array.isArray(hang.dumps)).toBe(true);
    expect(hang.dumps.length).toBe(2);
    expect(["deadlock", "blocked", "spinning", "waiting", "unknown"]).toContain(
      hang.verdict.kind,
    );
  }, 90000);
});
