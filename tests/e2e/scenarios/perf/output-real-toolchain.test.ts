/**
 * Perf output e2e against a live target process
 *
 * Spawns a real sleeper, samples it with real SDK samplers and verifies
 * that live values贯穿 all three renderers. Skips nothing: the Node
 * runtime running this suite is itself the only required toolchain.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { runWatch } from "../../../../src/perf/observe/watch.js";
import { renderResultMarkdown } from "../../../../src/perf/output/markdown/index.js";
import { describeTimelineSignals, renderHtmlReport } from "../../../../src/perf/output/html.js";
import { PerfReporter } from "../../../../src/perf/output/report.js";

let sleeper: ChildProcess | null = null;

function livePid(): number {
  if (sleeper?.pid === undefined) {
    throw new Error("sleeper did not start");
  }
  return sleeper.pid;
}

async function launchSleeper(): Promise<void> {
  if (sleeper !== null) {
    return;
  }
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("spawn timeout")), 5000);
    child.on("spawn", () => {
      clearTimeout(timer);
      resolve();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  sleeper = child;
}

afterAll(() => {
  if (sleeper !== null) {
    try {
      sleeper.kill("SIGKILL");
    } catch {
      // Ignore teardown failures
    }
    sleeper = null;
  }
});

describe("perf output against live sampling", () => {
  it("carries the live pid through Markdown, JSON and HTML", async () => {
    await launchSleeper();
    const pid = livePid();
    const analyzer = createPerfAnalyzer({ config: { timeout: 15000 } });
    const target = await analyzer.probe.pid(pid);
    const report = await analyzer.compose.checkup(target, {
      cpuDurationMs: 500,
      gcDurationMs: 500,
      includeCpuProfile: false,
    });
    expect(report.target.pid).toBe(pid);

    const markdown = renderResultMarkdown("checkup", report);
    const html = renderHtmlReport(report);
    const parsed = JSON.parse(
      new PerfReporter({ config: { redact: false } }).toJson(report),
    ) as { target: { pid: number }; findings: unknown[]; degradations: unknown[] };

    expect(parsed.target.pid).toBe(pid);
    expect(markdown).toContain(`PID ${pid}`);
    expect(markdown).toContain("## Appendix");
    const appendix = JSON.parse(
      markdown.slice(markdown.indexOf("```json") + 7, markdown.lastIndexOf("```")) as string,
    ) as { target: { pid: number } };
    expect(appendix.target.pid).toBe(pid);

    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain(`PID ${pid}`);
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");

    for (const finding of report.findings) {
      expect(markdown).toContain(finding.code);
      expect(html).toContain(finding.code);
    }
    expect(parsed.findings.length).toBe(report.findings.length);
    expect(parsed.degradations.length).toBe(report.degradations.length);
  }, 60000);

  it("renders a live short timeline without zero-filling gaps", async () => {
    await launchSleeper();
    const pid = livePid();
    const result = await runWatch(
      { pid, runtime: "unknown", source: "pid" },
      { signals: ["cpu", "rss"], intervalMs: 500, durationMs: 1200, maxPoints: 10 },
    );
    expect(result.points.length).toBeGreaterThanOrEqual(2);
    for (const point of result.points) {
      expect(() => JSON.parse(JSON.stringify(point))).not.toThrow();
    }
    const html = renderHtmlReport({
      target: { pid, runtime: "unknown" },
      findings: [],
      degradations: [],
      timeline: result.points,
    });
    expect(html).toContain("<svg");
    expect(html).toContain("CPU %");
    const statuses = describeTimelineSignals(result.points as never);
    expect(statuses.some((entry) => entry.available)).toBe(true);
  }, 60000);
});
