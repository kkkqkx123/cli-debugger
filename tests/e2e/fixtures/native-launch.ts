/**
 * Native launch utilities for E2E testing
 *
 * Compiles the C fixture with gcc and reports whether the LLDB toolchain
 * (lldb binary plus the Python lldb module used by the bridge) is usable.
 * Scenarios skip gracefully when the toolchain is missing.
 */

import { spawn, spawnSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

/** Native fixture directory */
export const FIXTURE_DIR = path.join(__dirname, "native");

/** Compile the fixture program; returns the binary path or null */
export async function compileSimpleProgram(): Promise<string | null> {
  try {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-debug-e2e-"));
    const origin = path.join(FIXTURE_DIR, "simple_program.c");
    const binary = path.join(dir, "simple_program");
    const compiled = spawnSync(
      "gcc",
      ["-g", "-O0", "-o", binary, origin],
      { encoding: "utf8", timeout: 120000 },
    );
    if (compiled.status !== 0) {
      return null;
    }
    return binary;
  } catch {
    return null;
  }
}

/** Check whether the LLDB toolchain is available for native debugging */
export async function checkNativeAvailable(): Promise<boolean> {
  const hasLldb = await new Promise<boolean>((resolve) => {
    const proc = spawn("lldb", ["--version"], { stdio: "pipe" });
    proc.on("error", () => resolve(false));
    proc.on("close", (code) => resolve(code === 0));
  });
  if (!hasLldb) {
    return false;
  }
  const hasModule = await new Promise<boolean>((resolve) => {
    const proc = spawn(
      "python3",
      ["-c", "import lldb; lldb.SBDebugger.Create().GetVersionString()"],
      { stdio: "pipe" },
    );
    proc.on("error", () => resolve(false));
    proc.on("close", (code) => resolve(code === 0));
  });
  if (!hasModule) {
    return false;
  }
  const binary = await compileSimpleProgram();
  return binary !== null;
}
