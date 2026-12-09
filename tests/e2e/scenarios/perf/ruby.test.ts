/**
 * Perf E2E: Ruby toolchain (stackprof, ruby-prof, memory_profiler, rbspy)
 *
 * Wrappers need no attach privileges; rbspy attach cases skip when ptrace is
 * unavailable. Each case probes the executable first and skips gracefully.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import {
  hasCommand,
  sleep,
  stopChild,
  writeTempScript,
} from "../../fixtures/language-toolchain.js";

const WORK_SCRIPT = `
def work
  sum = 0
  300_000.times { |i| sum += i }
  sum
end
work
`;

let rubySleeper: ChildProcess | null = null;

describe("Perf Ruby toolchain", () => {
  afterAll(() => {
    stopChild(rubySleeper);
    rubySleeper = null;
  });

  it("profiles CPU with stackprof", async ({ skip }) => {
    if (!hasCommand("ruby") || !hasCommand("stackprof")) {
      console.log("Ruby/stackprof not available, skipping");
      skip();
      return;
    }
    const script = await writeTempScript("ruby-e2e-", "work.rb", WORK_SCRIPT);
    const analyzer = createPerfAnalyzer({ config: { timeout: 120000 } });
    const profile = await analyzer.ruby.stackprof(["ruby", script], {
      timeout: 120000,
    });
    expect(profile.tool).toBe("stackprof");
    expect(profile.hotSpots.length).toBeGreaterThan(0);
  }, 180000);

  it("collects a call profile with ruby-prof", async ({ skip }) => {
    if (!hasCommand("ruby") || !hasCommand("ruby-prof")) {
      console.log("Ruby/ruby-prof not available, skipping");
      skip();
      return;
    }
    const script = await writeTempScript("ruby-e2e-", "work.rb", WORK_SCRIPT);
    const analyzer = createPerfAnalyzer({ config: { timeout: 120000 } });
    const profile = await analyzer.ruby.rubyProf([script], { timeout: 120000 });
    expect(profile.tool).toBe("ruby-prof");
    expect(profile.functions.length).toBeGreaterThan(0);
    expect(profile.functions[0]?.selfMs).toBeGreaterThan(0);
    expect(profile.functions[0]?.selfMs).toBeLessThan(60_000);
  }, 180000);

  it("collects allocations with memory_profiler", async ({ skip }) => {
    if (!hasCommand("ruby")) {
      console.log("Ruby not available, skipping");
      skip();
      return;
    }
    if (
      !hasCommand("memory_profiler") &&
      !hasCommand("ruby-memory-profiler")
    ) {
      console.log("memory_profiler not available, skipping");
      skip();
      return;
    }
    const script = await writeTempScript("ruby-e2e-", "work.rb", WORK_SCRIPT);
    const analyzer = createPerfAnalyzer({ config: { timeout: 120000 } });
    const profile = await analyzer.ruby.memory(["ruby", script], {
      timeout: 120000,
    });
    expect(profile.tool).toBe("ruby-memory-profiler");
    expect(profile.peakBytes).toBeGreaterThan(0);
  }, 180000);

  it("dumps stacks through rbspy", async ({ skip }) => {
    if (!hasCommand("ruby") || !hasCommand("rbspy")) {
      console.log("rbspy not available, skipping");
      skip();
      return;
    }
    rubySleeper = spawn("ruby", ["-e", "loop { sleep 0.01 }"], {
      stdio: "ignore",
    });
    await sleep(1500);
    const pid = rubySleeper.pid;
    if (pid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(pid);
    try {
      const dump = await analyzer.ruby.dump(target);
      expect(dump.threads.length).toBeGreaterThan(0);
      expect(dump.threads[0]?.frames.length ?? 0).toBeGreaterThan(0);
    } catch (error) {
      const message = (error as Error).message;
      if (/permission|ptrace|attach|denied/i.test(message)) {
        console.log(`rbspy attach unavailable, skipping: ${message}`);
        skip();
        return;
      }
      throw error;
    }
  }, 90000);
});
