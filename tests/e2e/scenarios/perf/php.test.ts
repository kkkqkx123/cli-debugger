/**
 * Perf E2E: PHP toolchain (Xdebug cachegrind, phpspy fallback, detection)
 *
 * Xdebug wraps the program and needs no attach privileges. phpspy attach is
 * optional; when the kernel blocks process_vm_readv the CPU path must fall
 * back to Xdebug instead of failing.
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import {
  hasCommand,
  sleep,
  stopChild,
} from "../../fixtures/language-toolchain.js";

const BUSY = "$s=0; for($i=0;$i<200000;$i++){ $s+=$i; } echo $s;";

let phpSleeper: ChildProcess | null = null;

describe("Perf PHP toolchain", () => {
  afterAll(() => {
    stopChild(phpSleeper);
    phpSleeper = null;
  });

  it("detects Xdebug and phpspy", async ({ skip }) => {
    if (!hasCommand("php")) {
      console.log("PHP not available, skipping");
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const detected = await analyzer.php.detect();
    expect(detected.xdebug).toBe(true);
    expect(typeof detected.phpspy).toBe("boolean");
  }, 30000);

  it("profiles CPU with Xdebug cachegrind", async ({ skip }) => {
    if (!hasCommand("php")) {
      skip();
      return;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "php-xdebug-e2e-"));
    const analyzer = createPerfAnalyzer({
      config: { allowDestructive: true, timeout: 60000 },
    });
    const profile = await analyzer.php.xdebug(["php", "-r", BUSY], {
      outputDir: dir,
    });
    expect(profile.tool).toBe("xdebug");
    expect(profile.hotSpots.length).toBeGreaterThan(0);
    expect(profile.durationMs).toBeGreaterThan(0);
  }, 120000);

  it("falls back to Xdebug when phpspy attach fails", async ({ skip }) => {
    if (!hasCommand("php")) {
      skip();
      return;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "php-fallback-e2e-"));
    phpSleeper = spawn(
      "php",
      ["-r", "while (true) { usleep(10000); }"],
      { stdio: "ignore" },
    );
    await sleep(1200);
    const pid = phpSleeper.pid;
    if (pid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({
      config: { allowDestructive: true, timeout: 5000 },
    });
    const target = await analyzer.probe.pid(pid);
    const profile = await analyzer.php.cpu(target, {
      durationMs: 1000,
      command: ["php", "-r", BUSY],
      outputDir: dir,
    });
    expect(["phpspy", "xdebug"]).toContain(profile.tool);
    expect(profile.hotSpots.length).toBeGreaterThan(0);
  }, 120000);
});
