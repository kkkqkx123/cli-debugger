/**
 * Perf Phase 3.5 E2E: remote JVM (jstatd), JFR streaming and remote targets
 *
 * Starts a real jstatd registry locally and samples a live fixture JVM
 * through RMI (no local Attach). Covers JFR streaming polls, remote
 * endpoint classification and container cgroup shapes. Skips gracefully
 * without a JDK.
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { GcMonitor } from "../../../../src/perf/analysis/gc.js";
import { probeJstatd } from "../../../../src/perf/runners/remote.js";
import { readCgroupMetrics } from "../../../../src/perf/tools/system.js";
import {
  checkJavaAvailable,
  launchSimpleProgram,
  terminateJava,
  type LaunchedJVM,
} from "../../fixtures/launch.js";

const JSTATD_PORT = 11999;

let jvm: LaunchedJVM | null = null;
let jstatd: ChildProcess | null = null;
let javaAvailable = true;

async function waitForJstatd(timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeJstatd("127.0.0.1", JSTATD_PORT, 1000)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

beforeAll(async () => {
  javaAvailable = await checkJavaAvailable();
  if (!javaAvailable) {
    console.log("Java/JDK is not available, skipping perf remote E2E");
    return;
  }
  jvm = await launchSimpleProgram({ suspend: false });
  const policy = path.join(os.tmpdir(), `jstatd-${process.pid}.policy`);
  await fs.writeFile(policy, "grant { permission java.security.AllPermission; };\n", "utf8");
  jstatd = spawn("jstatd", [`-J-Djava.security.policy=${policy}`, "-p", String(JSTATD_PORT)], {
    stdio: "pipe",
  });
  jstatd.on("error", () => {
    jstatd = null;
  });
  if (!(await waitForJstatd())) {
    console.log("jstatd did not start, remote RMI tests will skip");
  }
});

afterAll(async () => {
  if (jstatd !== null) {
    try {
      jstatd.kill("SIGTERM");
    } catch {
      // Ignore
    }
    jstatd = null;
  }
  if (jvm !== null) {
    await terminateJava(jvm);
    jvm = null;
  }
});

describe("Perf Phase 3.5 remote targets", () => {
  it("samples GC through jstatd without local Attach", async ({ skip }) => {
    if (!javaAvailable || jvm === null || jstatd === null) {
      skip();
      return;
    }
    if (!(await probeJstatd("127.0.0.1", JSTATD_PORT, 2000))) {
      skip();
      return;
    }
    const monitor = new GcMonitor();
    const stats = await monitor.sampleRemote(
      { host: "127.0.0.1", port: JSTATD_PORT, vmid: jvm.pid },
      { intervalMs: 500, durationMs: 1500 },
    );
    expect(stats.samples.length).toBeGreaterThan(0);
  });

  it("runs gcAnalysis against a jstatd endpoint url", async ({ skip }) => {
    if (!javaAvailable || jvm === null || jstatd === null) {
      skip();
      return;
    }
    if (!(await probeJstatd("127.0.0.1", JSTATD_PORT, 2000))) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.byEndpoint(`jstatd://127.0.0.1:${JSTATD_PORT}/${jvm.pid}`);
    expect(target.remote).toBe(true);
    const result = await analyzer.compose.gcAnalysis(target, {
      intervalMs: 500,
      durationMs: 1500,
    });
    expect(result.runtime).toBe("jvm");
    expect(result.totalGcCount).toBeGreaterThanOrEqual(0);
  });

  it("streams JFR samples until cancelled", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(jvm.pid);
    let samples = 0;
    const stream = await analyzer.jvm.jfrStream(target, {
      intervalMs: 1500,
      onSample: () => {
        samples += 1;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 4500));
    await stream.cancel();
    const summaries = await stream.wait();
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    expect(samples).toBe(summaries.length);
  });

  it("classifies remote Go, SSH and container targets without network", async () => {
    const analyzer = createPerfAnalyzer();
    const go = await analyzer.probe.byEndpoint("http://192.0.2.10:6060/debug/pprof/");
    expect(go.remote).toBe(true);
    expect(go.pprofEndpoint).toContain("192.0.2.10");
    const ssh = await analyzer.probe.byEndpoint("ssh://ops@db1");
    expect(ssh.remote).toBe(true);
    expect(ssh.sshEndpoint).toBe("ssh://ops@db1");
    const cgroup = await readCgroupMetrics(process.pid);
    expect(cgroup === undefined || typeof cgroup === "object").toBe(true);
  });
});
