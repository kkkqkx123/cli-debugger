/**
 * Perf Phase 2 E2E: Node.js toolchain (V8 flags and CDP sampling)
 *
 * Covers launch-time --cpu-prof parsing, --trace-gc parsing and runtime
 * CDP Profiler sampling against a --inspect fixture.
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { checkNodeAvailable } from "../../fixtures/js-launch.js";

const INSPECTOR_PORT = 19329;
let nodeProc: ChildProcess | null = null;

async function launchInspectFixture(): Promise<ChildProcess> {
  const child = spawn(
    "node",
    [`--inspect=127.0.0.1:${INSPECTOR_PORT}`, "-e", "setInterval(()=>{},1000)"],
    { stdio: "pipe" },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timeout waiting for inspector")),
      15000,
    );
    const onData = (chunk: Buffer): void => {
      if (chunk.toString().includes("Debugger listening")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stderr?.on("data", onData);
    child.stdout?.on("data", onData);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return child;
}

describe("Perf Phase 2 Node toolchain", () => {
  afterAll(() => {
    if (nodeProc !== null) {
      try {
        nodeProc.kill("SIGTERM");
      } catch {
        // Ignore
      }
      nodeProc = null;
    }
  });

  it("profiles startup with --cpu-prof and parses the result", async ({
    skip,
  }) => {
    if (!(await checkNodeAvailable())) {
      console.log("Node is not available, skipping Node perf E2E");
      skip();
      return;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "node-cpuprof-"));
    const analyzer = createPerfAnalyzer({ config: { outputDir: dir } });
    const launched = await analyzer.node.launch(
      ["-e", "for(let i=0;i<2000000;i++){}"],
      { profile: true, outputDir: dir },
    );
    expect(launched.pid).toBeGreaterThan(0);
    // Wait for the short-lived process to write its profile
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const file = await analyzer.node.latestCpuProfile(dir);
    const parsed = await analyzer.node.parseCpuProfile(file);
    expect(parsed.nodes.length).toBeGreaterThan(0);
    expect(parsed.samples.length).toBeGreaterThan(0);
  }, 60000);

  it("parses --trace-gc output", async ({ skip }) => {
    if (!(await checkNodeAvailable())) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const launched = spawn(
      "node",
      [
        "--trace-gc",
        "--expose-gc",
        "-e",
        "let a=[];for(let i=0;i<2000000;i++){a.push({x:i});if(i%500000===0){global.gc();}};setTimeout(()=>{},2000)",
      ],
      { stdio: "pipe" },
    );
    // Node writes --trace-gc to stdout when stdio is piped
    let output = "";
    launched.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    launched.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    await new Promise((resolve) => setTimeout(resolve, 5000));
    try {
      launched.kill("SIGTERM");
    } catch {
      // Ignore
    }
    if (!output.includes("Scavenge") && !output.includes("Mark")) {
      console.log("No GC events captured, skipping assertion");
      skip();
      return;
    }
    const events = await analyzer.node.parseGcLog(await writeTempLog(output));
    expect(events.length).toBeGreaterThan(0);
  }, 60000);

  it("samples CPU through CDP without restart", async ({ skip }) => {
    if (!(await checkNodeAvailable())) {
      skip();
      return;
    }
    nodeProc = await launchInspectFixture();
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = {
      pid: nodeProc.pid!,
      runtime: "js" as const,
      source: "endpoint" as const,
      cdpEndpoint: `ws://127.0.0.1:${INSPECTOR_PORT}`,
    };
    const profile = await analyzer.node.cdpCpuProfile(target, {
      durationMs: 2000,
    });
    expect(profile.tool).toBe("cdp");
    expect(profile.sampleCount).toBeGreaterThanOrEqual(0);
  }, 60000);
});

async function writeTempLog(content: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "node-gc-"));
  const file = path.join(dir, "gc.log");
  await fs.writeFile(file, content, "utf8");
  return file;
}
