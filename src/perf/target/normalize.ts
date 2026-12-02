import type { PerfRuntime } from "../types/index.js";

/**
 * Target normalization
 *
 * Pure host and runtime helpers without process access.
 */


export const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"]);

export function isLocalHost(host: string | undefined): boolean {
  return host === undefined || LOCAL_HOSTS.has(host.toLowerCase());
}

export function normalizeRuntime(runtime: string | undefined): PerfRuntime | undefined {
  if (
    runtime === "jvm" ||
    runtime === "go" ||
    runtime === "python" ||
    runtime === "js" ||
    runtime === "rust" ||
    runtime === "dotnet" ||
    runtime === "ruby" ||
    runtime === "php" ||
    runtime === "native" ||
    runtime === "unknown"
  ) {
    return runtime;
  }
  return undefined;
}

export function deriveJdkHome(candidate: string | undefined): string | undefined {
  if (candidate === undefined) {
    return undefined;
  }
  const normalized = candidate.replace(/\\/g, "/");
  if (normalized.endsWith("/jre/bin/java")) {
    return normalized.slice(0, -"/jre/bin/java".length);
  }
  if (normalized.endsWith("/bin/java")) {
    return normalized.slice(0, -"/bin/java".length);
  }
  return undefined;
}
