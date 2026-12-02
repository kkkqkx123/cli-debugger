/**
 * PerfProber — target discovery
 */

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { supportsPerf } from "../capability.js";
import type { PerfCapable } from "../capability.js";
import { parseJps } from "../parsers/jvm/jps.js";
import { getPerfTool } from "../registry.js";
import type { TargetResolver } from "../target/index.js";
import type { JdkProcess, PerfRuntime, PerfTarget, PerfTargetHint } from "../types/index.js";

/** A discoverable process for `dap perf probe --all` */
export interface PerfProcessInfo {
  pid: number;
  name: string;
  command: string;
  runtime: PerfRuntime;
}

function inferRuntime(executable: string): PerfRuntime {
  const base = path.basename(executable);
  if (/^java(w)?$/.test(base)) {
    return "jvm";
  }
  if (/^python[\d.]*$/.test(base)) {
    return "python";
  }
  if (base === "node") {
    return "js";
  }
  if (base === "dotnet") {
    return "dotnet";
  }
  if (/^ruby/.test(base)) {
    return "ruby";
  }
  if (/^php/.test(base)) {
    return "php";
  }
  return "native";
}

/** Options for PerfProber */
export interface PerfProberOptions {
  resolver: TargetResolver;
  resolveTargetHint?: () => Promise<PerfTargetHint | null>;
  sessionId?: string;
}

/** Resolve performance targets from PID, port, name, endpoint or session */
export class PerfProber {
  private readonly resolver: TargetResolver;
  private readonly resolveTargetHint:
    (() => Promise<PerfTargetHint | null>) | undefined;
  private readonly sessionId: string | undefined;

  constructor(options: PerfProberOptions) {
    this.resolver = options.resolver;
    this.resolveTargetHint = options.resolveTargetHint;
    this.sessionId = options.sessionId;
  }

  /** Resolve by PID */
  async pid(pid: number): Promise<PerfTarget> {
    return this.resolver.byPid(pid, this.sessionExtras());
  }

  /** Resolve by listening port */
  async byPort(port: number): Promise<PerfTarget> {
    return this.resolver.byPort(port, this.sessionExtras());
  }

  /** Resolve by process name; requires exactly one match */
  async byName(pattern: string): Promise<PerfTarget> {
    return this.resolver.byName(pattern, this.sessionExtras());
  }

  /** Resolve by HTTP / CDP endpoint URL */
  async byEndpoint(
    endpoint: string,
    options: { runtime?: PerfTarget["runtime"] } = {},
  ): Promise<PerfTarget> {
    return this.resolver.byEndpoint(endpoint, {
      ...this.sessionExtras(),
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    });
  }

  /** List all targets matching a process name */
  async listByName(pattern: string): Promise<PerfTarget[]> {
    return this.resolver.listByName(pattern);
  }

  /** Resolve from a debug session client */
  async fromSession(client: PerfCapable): Promise<PerfTarget | null> {
    if (!supportsPerf(client)) {
      return null;
    }
    const hint = await client.resolvePerfTargetHint?.();
    if (hint === null || hint === undefined) {
      return null;
    }
    return this.resolver.resolveFromHint(hint, this.sessionExtras());
  }

  /** Resolve from the bound session hint */
  async currentTarget(): Promise<PerfTarget | null> {
    if (this.resolveTargetHint === undefined) {
      return null;
    }
    const hint = await this.resolveTargetHint();
    if (hint === null) {
      return null;
    }
    return this.resolver.resolveFromHint(hint, this.sessionExtras());
  }

  /** List JVM processes using jps -l -v */
  async listJvms(): Promise<JdkProcess[]> {
    const tool = getPerfTool("jps");
    if (tool === undefined) {
      return [];
    }
    const result = await tool.run({ args: ["-l", "-v"] });
    return parseJps(result.stdout);
  }

  /**
   * List discoverable local processes.
   *
   * Linux reads /proc directly; other platforms fall back to jps so JVM
   * targets remain discoverable. This is a read-only scan.
   */
  async listProcesses(): Promise<PerfProcessInfo[]> {
    if (process.platform !== "linux") {
      const jvms = await this.listJvms().catch(() => []);
      return jvms.map((entry) => ({
        pid: entry.pid,
        name: entry.mainClass ?? "java",
        command: entry.args.join(" "),
        runtime: "jvm" as const,
      }));
    }

    let entries: string[];
    try {
      entries = await fs.readdir("/proc");
    } catch {
      return [];
    }

    const processes: PerfProcessInfo[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      const pid = Number.parseInt(entry, 10);
      if (!Number.isFinite(pid) || pid <= 0) {
        continue;
      }
      const cmdline = await fs
        .readFile(`/proc/${pid}/cmdline`, "utf8")
        .catch(() => "");
      const argv = cmdline.split("\0").filter((part) => part !== "");
      if (argv.length === 0) {
        continue;
      }
      const comm = await fs
        .readFile(`/proc/${pid}/comm`, "utf8")
        .catch(() => "");
      const executable = argv[0] ?? "";
      processes.push({
        pid,
        name: comm.trim() === "" ? path.basename(executable) : comm.trim(),
        command: argv.join(" "),
        runtime: inferRuntime(executable),
      });
    }
    processes.sort((left, right) => left.pid - right.pid);
    return processes;
  }

  private sessionExtras(): { sessionId?: string } {
    return this.sessionId === undefined ? {} : { sessionId: this.sessionId };
  }
}
