/**
 * LLDB E2E for Swift, Rust and Objective-C programs.
 *
 * Each language compiles a tiny fixture and drives LLDBClient in launch
 * mode. Scenarios skip when the compiler for that language is missing:
 * swiftc for Swift, rustc for Rust and clang on macOS for Objective-C.
 */

import { describe, expect, it, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLDBClient } from "../../../../src/protocol/lldb/client.js";
import { hasCommand } from "../../fixtures/dap-hosting.js";
import type { DebugConfig } from "../../../../src/types/config.js";

let workDir: string | null = null;

afterEach(async () => {
  if (client !== null) {
    await client.close().catch(() => undefined);
    client = null;
  }
});

let client: LLDBClient | null = null;

async function tempDir(): Promise<string> {
  if (workDir === null) {
    workDir = await mkdtemp(join(tmpdir(), "lldb-langs-e2e-"));
  }
  return workDir;
}

async function compile(
  compiler: string,
  args: string[],
): Promise<string | null> {
  try {
    const dir = await tempDir();
    const result = spawnSync(compiler, args, {
      cwd: dir,
      encoding: "utf8",
      timeout: 120000,
    });
    return result.status === 0 ? args[args.length - 2] ?? null : null;
  } catch {
    return null;
  }
}

async function runLaunchChecks(
  binary: string,
  source: string,
  breakpointLine: number,
  localName: string,
): Promise<void> {
  client = new LLDBClient({
    protocol: "lldb",
    target: binary,
    timeout: 30000,
    stopAtEntry: true,
  } as unknown as DebugConfig);
  await client.connect();
  expect(client.isConnected()).toBe(true);

  const threads = await client.threads();
  expect(threads.length).toBeGreaterThan(0);
  const threadId = threads[0]?.id ?? "";
  const frames = await client.stack(threadId);
  expect(frames.length).toBeGreaterThan(0);

  const version = await client.version();
  expect(version.runtimeName).toBe("lldb");

  // Drain the entry stop before arming the breakpoint.
  const entry = await client.waitForEvent(30000);
  expect(entry).not.toBeNull();

  const bpIds = await client.setBreakpoint(`${source}:${breakpointLine}`);
  expect(bpIds.length).toBeGreaterThan(0);

  await client.resume();
  const stopped = await client.waitForEvent(30000);
  expect(stopped).not.toBeNull();

  const stoppedThread = stopped?.threadId ?? threadId;
  const locals = await client.locals(stoppedThread, 0);
  expect(locals.map((entry) => entry.name)).toContain(localName);
}

const SWIFT_SOURCE = [
  "func add(_ left: Int, _ right: Int) -> Int {",
  "    return left + right",
  "}",
  "",
  "var total = 0",
  "for i in 1...10 {",
  "    total = add(total, i)",
  "}",
  "print(total)",
].join("\n");

const RUST_SOURCE = [
  "fn add(left: i32, right: i32) -> i32 {",
  "    left + right",
  "}",
  "",
  "fn main() {",
  "    let mut total = 0;",
  "    for i in 1..=10 {",
  "        total = add(total, i);",
  "    }",
  "    println!(\"{}\", total);",
  "}",
].join("\n");

const OBJC_SOURCE = [
  "#import <stdio.h>",
  "",
  "int add(int left, int right) {",
  "    return left + right;",
  "}",
  "",
  "int main(void) {",
  "    int total = 0;",
  "    for (int i = 1; i <= 10; i++) {",
  "        total = add(total, i);",
  "    }",
  "    printf(\"%d\\n\", total);",
  "    return 0;",
  "}",
].join("\n");

describe.skipIf(!hasCommand("swiftc"))("LLDB E2E (swift)", () => {
  it("launches a swift program and hits a breakpoint", async () => {
    const dir = await tempDir();
    const { writeFile } = await import("node:fs/promises");
    const source = join(dir, "main.swift");
    const binary = join(dir, "main-swift");
    await writeFile(source, SWIFT_SOURCE, "utf8");
    const built = await compile("swiftc", ["-g", "-O0", "-o", binary, source]);
    if (built === null) {
      console.log("swift e2e skipped: swiftc build failed");
      return;
    }
    await runLaunchChecks(binary, source, 3, "right");
  }, 90000);
});

describe.skipIf(!hasCommand("rustc"))("LLDB E2E (rust)", () => {
  it("launches a rust program and hits a breakpoint", async () => {
    const dir = await tempDir();
    const { writeFile } = await import("node:fs/promises");
    const source = join(dir, "main.rs");
    const binary = join(dir, "main-rust");
    await writeFile(source, RUST_SOURCE, "utf8");
    const built = await compile("rustc", ["-g", "-C", "opt-level=0", "-o", binary, source]);
    if (built === null) {
      console.log("rust e2e skipped: rustc build failed");
      return;
    }
    await runLaunchChecks(binary, source, 2, "right");
  }, 90000);
});

const OBJC_AVAILABLE = process.platform === "darwin" && hasCommand("clang");

describe.skipIf(!OBJC_AVAILABLE)("LLDB E2E (objective-c)", () => {
  it("launches an objective-c program and hits a breakpoint", async () => {
    const dir = await tempDir();
    const { writeFile } = await import("node:fs/promises");
    const source = join(dir, "main.m");
    const binary = join(dir, "main-objc");
    await writeFile(source, OBJC_SOURCE, "utf8");
    const built = await compile("clang", ["-x", "objective-c", "-g", "-O0", "-o", binary, source]);
    if (built === null) {
      console.log("objective-c e2e skipped: clang build failed");
      return;
    }
    await runLaunchChecks(binary, source, 3, "right");
  }, 90000);
});

afterEach(async () => {
  if (workDir !== null) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    workDir = null;
  }
});
