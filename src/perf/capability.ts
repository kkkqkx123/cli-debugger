/**
 * Perf capability detection and executable discovery
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import type { PerfTargetHint } from "./types/index.js";

/** Optional capability exposed by a protocol client */
export interface PerfCapable {
  /** Return only the target hints the client actually knows */
  resolvePerfTargetHint?(): Promise<PerfTargetHint | null>;
  /** Whether this client supports performance analysis targeting */
  supportsPerf?(): boolean;
}

/** Check whether a client implements PerfCapable */
export function supportsPerf(client: unknown): client is PerfCapable {
  return (
    typeof client === "object" &&
    client !== null &&
    typeof (client as PerfCapable).resolvePerfTargetHint === "function"
  );
}

/** Options for executable discovery */
export interface FindExecutableOptions {
  toolPaths?: Record<string, string>;
  jdkHome?: string;
  extraDirs?: string[];
}

function executableNames(name: string): string[] {
  if (process.platform !== "win32") {
    return [name];
  }
  if (path.extname(name) !== "") {
    return [name];
  }
  const exts = (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean);
  return [...exts.map((ext) => `${name}${ext.toLowerCase()}`), name];
}

function isExecutableFile(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
      return false;
    }
    const mode = process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK;
    fs.accessSync(file, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Memoized PATH-scan hits. A full scan stats every directory, so repeated
 * probes for the same tool repeat that work; a hit revalidates with a
 * single stat so deleted binaries never go stale. Misses stay uncached so
 * newly installed tools are picked up without a restart.
 */
const executableCache = new Map<string, string>();

function cacheKey(name: string, options: FindExecutableOptions): string {
  const jdkHome = options.jdkHome?.trim() ?? "";
  const extraDirs = (options.extraDirs ?? []).join(path.delimiter);
  return `${name} ${jdkHome} ${extraDirs} ${process.env["PATH"] ?? ""}`;
}

/**
 * Locate an executable by explicit override, JDK home, extra dirs or PATH.
 */
export function findExecutable(
  name: string,
  options: FindExecutableOptions = {},
): string | undefined {
  if (!name.trim()) {
    return undefined;
  }

  const override = options.toolPaths?.[name];
  if (override !== undefined) {
    return isExecutableFile(override) ? override : undefined;
  }

  if (name.includes(path.sep) || (process.platform === "win32" && name.includes("/"))) {
    const resolved = path.resolve(name);
    return isExecutableFile(resolved) ? resolved : undefined;
  }

  const key = cacheKey(name, options);
  const cached = executableCache.get(key);
  if (cached !== undefined) {
    if (isExecutableFile(cached)) {
      return cached;
    }
    executableCache.delete(key);
  }

  const dirs: string[] = [];
  if (options.jdkHome !== undefined && options.jdkHome.trim() !== "") {
    dirs.push(path.join(options.jdkHome, "bin"));
  }
  for (const dir of options.extraDirs ?? []) {
    dirs.push(dir);
  }
  for (const dir of (process.env["PATH"] ?? "").split(path.delimiter)) {
    if (dir.trim() !== "") {
      dirs.push(dir);
    }
  }

  for (const dir of dirs) {
    for (const candidate of executableNames(name)) {
      const fullPath = path.join(dir, candidate);
      if (isExecutableFile(fullPath)) {
        executableCache.set(key, fullPath);
        return fullPath;
      }
    }
  }
  return undefined;
}

/** Alias matching the design document's capability API */
export const findTool = findExecutable;

/** Check whether a platform is supported by a tool definition */
export function isPlatformSupported(
  platforms: string[],
  platform: string = process.platform,
): boolean {
  return platforms.includes("any") || platforms.includes(platform);
}

/** Result of a perf capability probe */
export interface PerfCapabilityCheck {
  available: boolean;
  reason?: string;
  suggestions: string[];
}

/**
 * Probe perf availability: platform, executable, paranoid level and a
 * trial `perf stat` run. Returns guidance instead of throwing so checkup
 * can record a degradation.
 */
export async function checkPerfCapability(
  options: FindExecutableOptions = {},
): Promise<PerfCapabilityCheck> {
  if (process.platform !== "linux") {
    return {
      available: false,
      reason: `perf is only supported on Linux (current: ${process.platform})`,
      suggestions: [
        "On macOS use sample; on Windows use wpr.",
        "Run the analysis on a Linux host or through the daemon.",
      ],
    };
  }
  const executable = findExecutable("perf", options);
  if (executable === undefined) {
    return {
      available: false,
      reason: "Executable 'perf' was not found",
      suggestions: [
        "Install linux-tools matching the running kernel.",
        'Set plugins.perf.toolPaths["perf"] explicitly.',
      ],
    };
  }
  const { readPerfEventParanoid } = await import("./tools/proc.js");
  const paranoid = await readPerfEventParanoid();
  if (paranoid !== undefined && paranoid > 1) {
    return {
      available: false,
      reason: `kernel.perf_event_paranoid is ${paranoid}, unprivileged sampling is restricted`,
      suggestions: [
        "Run with CAP_PERFMON or as root.",
        "Ask an administrator to set kernel.perf_event_paranoid to -1 or 1.",
      ],
    };
  }
  const { LocalCommandRunner } = await import("./runners/runner.js");
  try {
    const result = await new LocalCommandRunner().run(
      executable,
      ["stat", "-e", "cycles", "sleep", "0.1"],
      { timeout: 15000 },
    );
    if (result.exitCode !== 0) {
      return {
        available: false,
        reason: "perf trial run failed",
        suggestions: ["Check CAP_PERFMON and kernel.perf_event_paranoid."],
      };
    }
  } catch {
    return {
      available: false,
      reason: "perf trial run failed",
      suggestions: ["Check CAP_PERFMON and kernel.perf_event_paranoid."],
    };
  }
  return { available: true, suggestions: [] };
}