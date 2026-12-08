/**
 * Daemon-e2e CLI contract for probe and checkup commands
 *
 * Covers target-free discovery commands, snapshot JSON/Markdown shapes,
 * checkup Markdown plus envelope semantics and failure contracts.
 * Asserts only shape, key containment, parseability and exit codes.
 */

import { describe, it, expect, afterAll } from "vitest";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

describe("perf CLI probe commands", () => {
  it("lists capabilities as parseable JSON", async () => {
    const result = await runCli(["perf", "list", "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as Array<{ name?: string }>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
    const names = parsed.map((entry) => entry.name);
    expect(names).toContain("system.snapshot");
    expect(names).toContain("checkup");
  });

  it("lists capabilities as text containing the snapshot entry", async () => {
    const result = await runCli(["perf", "list"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("system.snapshot");
    expect(result.stdout).toContain("capability");
  });

  it("reports doctor status as parseable JSON", async () => {
    const result = await runCli(["perf", "doctor", "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as {
      schemaVersion?: number;
      checks?: unknown[];
      tools?: unknown[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(Array.isArray(parsed.tools)).toBe(true);
  });

  it("probes processes without a target filter", async () => {
    const result = await runCli(["perf", "probe", "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const trimmed = result.stdout.trim();
    if (trimmed.startsWith("{")) {
      const parsed = JSON.parse(trimmed) as { type?: string };
      expect(parsed.type).toBe("message");
    } else {
      const parsed = JSON.parse(trimmed) as unknown[];
      expect(Array.isArray(parsed)).toBe(true);
    }
  });

  it("emits an agent manifest with exit-code documentation", async () => {
    const result = await runCli(["perf", "agent", "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as {
      schemaVersion?: number;
      exitCodes?: unknown[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(Array.isArray(parsed.exitCodes)).toBe(true);
  });
});

describe("perf CLI snapshot and checkup contract", () => {
  it("wraps snapshot JSON in a versioned envelope", async () => {
    const pid = await livePid();
    const result = await runCli([
      "perf",
      "run",
      "system.snapshot",
      "--pid",
      String(pid),
      "--json",
      "--envelope",
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as {
      schemaVersion?: number;
      kind?: string;
      runId?: string;
      createdAt?: string;
      result?: { process?: { pid?: number } };
      degradations?: unknown[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.kind).toBe("system.snapshot");
    expect(typeof parsed.runId).toBe("string");
    expect(typeof parsed.createdAt).toBe("string");
    expect(parsed.result?.process?.pid).toBe(pid);
    expect(Array.isArray(parsed.degradations)).toBe(true);
  });

  it("renders checkup Markdown with an appendix carrying the live pid", async () => {
    const pid = await livePid();
    const result = await runCli([
      "perf",
      "run",
      "checkup",
      "--pid",
      String(pid),
      "--duration",
      "500ms",
      "--format",
      "md",
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("# perf checkup");
    expect(result.stdout).toContain(String(pid));
    expect(result.stdout).toContain("## Appendix");
    const appendix = JSON.parse(
      result.stdout.slice(result.stdout.indexOf("```json") + 7, result.stdout.lastIndexOf("```")) as string,
    ) as { target?: { pid?: number } };
    expect(appendix.target?.pid).toBe(pid);
  });

  it("keeps snapshot stdout and output file consistent", async () => {
    const pid = await livePid();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-cli-out-"));
    const file = path.join(dir, "snapshot.json");
    try {
      const result = await runCli([
        "perf",
        "run",
        "system.snapshot",
        "--pid",
        String(pid),
        "--json",
        "--output-file",
        file,
      ]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const stdoutParsed = JSON.parse(result.stdout) as { process?: { pid?: number } };
      expect(stdoutParsed.process?.pid).toBe(pid);
      const fileRaw = fs.readFileSync(file, "utf8");
      const fileParsed = JSON.parse(fileRaw) as { process?: { pid?: number } };
      expect(fileParsed.process?.pid).toBe(pid);
      expect(fileParsed.process?.pid).toBe(stdoutParsed.process?.pid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("separates stdout and stderr on invalid input", async () => {
    const missing = await runCli(["perf", "run", "system.snapshot"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("No performance target");
    expect(missing.stdout).not.toContain("Error:");

    const unknown = await runCli(["perf", "run", "no.such.capability", "--pid", "1"]);
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain("Unknown capability");
  });
});
