/**
 * Daemon-e2e output checks against the built CLI
 *
 * Spawns a real sleeper and drives dist/cli/index.js for two formats.
 * stdout must stay parseable JSON in the default path and Markdown
 * with an appendix in the md path.
 */

import { describe, it, expect, afterAll } from "vitest";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

let sleeper: ChildProcess | null = null;

async function livePid(): Promise<number> {
  if (sleeper?.pid !== undefined) {
    return sleeper.pid;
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
  if (child.pid === undefined) {
    throw new Error("sleeper did not start");
  }
  return child.pid;
}

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], {
      timeout: 30000,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    const failure = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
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

describe("built CLI perf output", () => {
  it("emits parseable JSON for system.snapshot", async () => {
    const pid = await livePid();
    const result = await runCli(["perf", "run", "system.snapshot", "--pid", String(pid)]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { process?: { pid?: number } };
    expect(parsed.process?.pid).toBe(pid);
    expect(result.stdout).not.toContain("rows omitted");
  });

  it("emits Markdown with an appendix for system.snapshot", async () => {
    const pid = await livePid();
    const result = await runCli([
      "perf",
      "run",
      "system.snapshot",
      "--pid",
      String(pid),
      "--format",
      "md",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("# perf system.snapshot");
    expect(result.stdout).toContain(String(pid));
    expect(result.stdout).toContain("## Appendix");
  });
});
