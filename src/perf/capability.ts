/**
 * Perf capability detection and executable discovery
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import type { PerfTargetHint } from "./types.js";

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