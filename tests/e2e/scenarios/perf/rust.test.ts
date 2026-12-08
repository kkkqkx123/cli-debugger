/**
 * Perf E2E: Rust toolchain (DHAT allocations, perf CPU fallback)
 *
 * pprof-rs requires a cooperating target; here we verify the two local
 * paths that do not need an embedded endpoint: valgrind DHAT and the perf
 * fallback used when pprof-rs is unreachable.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { PerfError } from "../../../../src/perf/errors.js";
import {
  hasCommand,
  sleep,
  stopChild,
} from "../../fixtures/language-toolchain.js";

const RUST_PROGRAM = `
fn main() {
    let mut values: Vec<String> = Vec::new();
    for i in 0..20_000 {
        values.push(format!("item-{i}"));
    }
    println!("{}", values.len());
}
`;

const NODE_BUSY = `
const end = Date.now() + 20000;
let value = 0;
while (Date.now() < end) {
  for (let i = 0; i < 100000; i += 1) value += i;
}
`;

let nodeSleeper: ChildProcess | null = null;

describe("Perf Rust toolchain", () => {
  afterAll(() => {
    stopChild(nodeSleeper);
    nodeSleeper = null;
  });

  it("profiles allocations through valgrind DHAT", async ({ skip }) => {
    if (!hasCommand("rustc") || !hasCommand("valgrind")) {
      console.log("rustc/valgrind not available, skipping");
      skip();
      return;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rust-dhat-e2e-"));
    const source = path.join(dir, "main.rs");
    const binary = path.join(dir, "fixture");
    await fs.writeFile(source, RUST_PROGRAM, "utf8");
    const compiled = spawnSync("rustc", ["-O", source, "-o", binary], {
      encoding: "utf8",
      timeout: 120000,
    });
    if (compiled.status !== 0) {
      console.log(`rustc failed: ${compiled.stderr.slice(0, 300)}`);
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 120000 } });
    const profile = await analyzer.rust.dhat([binary], { timeout: 120000 });
    expect(profile.tool).toBe("dhat");
    expect(profile.topAllocs.length).toBeGreaterThan(0);
    expect(profile.peakBytes).toBeGreaterThan(0);
  }, 240000);

  it("falls back to perf when pprof-rs is unreachable", async ({ skip }) => {
    if (!hasCommand("perf")) {
      console.log("perf not available, skipping");
      skip();
      return;
    }
    nodeSleeper = spawn(process.execPath, ["-e", NODE_BUSY], {
      stdio: "ignore",
    });
    await sleep(1200);
    const pid = nodeSleeper.pid;
    if (pid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 60000 } });
    const detected = await analyzer.probe.pid(pid);
    const target = { ...detected, runtime: "rust" as const };
    try {
      const profile = await analyzer.rust.cpu(target, { durationMs: 1000 });
      expect(profile.tool).toBe("perf");
      expect(profile.durationMs).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(profile.hotSpots)).toBe(true);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect(["perf.permission_denied", "perf.tool_not_found", "perf.attach_failed"]).toContain(
        (error as PerfError).code,
      );
    }
  }, 120000);
});
