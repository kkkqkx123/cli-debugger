/**
 * Target resolver
 *
 * Merges protocol hints with process discovery and Linux procfs probes to
 * produce a PerfTarget. Protocol clients never resolve PIDs themselves.
 */

import path from "node:path";
import process from "node:process";
import { getProcessDiscoverer } from "../platform/process.js";
import type { ProcessDiscoverer, ProcessInfo } from "../platform/interface.js";
import { PerfError, PerfErrorCode } from "./errors.js";
import type {
  PerfRuntime,
  PerfTarget,
  PerfTargetHint,
  PerfTargetSource,
} from "./types.js";
import { linuxProcReader } from "./tools/proc.js";
import type { ProcReader } from "./tools/proc.js";

/** Options for TargetResolver */
export interface TargetResolverOptions {
  discoverer?: ProcessDiscoverer;
  proc?: ProcReader;
  jdkHome?: string;
}

/** Target resolution input from CLI or SDK */
export interface ResolveTargetInput {
  pid?: number;
  port?: number;
  name?: string;
  endpoint?: string;
  jmxEndpoint?: string;
  host?: string;
  runtime?: PerfRuntime;
  sessionId?: string;
}

interface ResolveExtras {
  runtime?: PerfRuntime;
  sessionId?: string;
  jdkHome?: string;
  source?: PerfTargetSource;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"]);

function isLocalHost(host: string | undefined): boolean {
  return host === undefined || LOCAL_HOSTS.has(host.toLowerCase());
}

function normalizeRuntime(runtime: string | undefined): PerfRuntime | undefined {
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

/** Resolve OS process details into a PerfTarget */
export class TargetResolver {
  private readonly discoverer: ProcessDiscoverer;
  private readonly proc: ProcReader;
  private readonly jdkHomeOverride: string | undefined;

  constructor(options: TargetResolverOptions = {}) {
    this.discoverer = options.discoverer ?? getProcessDiscoverer();
    this.proc = options.proc ?? linuxProcReader;
    this.jdkHomeOverride = options.jdkHome;
  }

  /** Resolve from explicit CLI input */
  async resolve(input: ResolveTargetInput): Promise<PerfTarget> {
    const extras: ResolveExtras = {
      ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    };

    if (input.pid !== undefined) {
      return this.byPid(input.pid, extras);
    }
    if (input.port !== undefined) {
      return this.byPort(input.port, { ...extras, host: input.host });
    }
    if (input.name !== undefined) {
      return this.byName(input.name, extras);
    }
    if (input.endpoint !== undefined) {
      return this.byEndpoint(input.endpoint, extras);
    }
    if (input.jmxEndpoint !== undefined) {
      return this.remoteTarget({
        endpoint: input.jmxEndpoint,
        host: input.host,
        runtime: input.runtime ?? "jvm",
        sessionId: input.sessionId,
      });
    }
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "No performance target was specified",
      ["Use --pid, --port, --name, --endpoint or --jmx."],
    );
  }

  /** Resolve from a protocol-provided hint */
  async resolveFromHint(
    hint: PerfTargetHint | null | undefined,
    extras: ResolveExtras = {},
  ): Promise<PerfTarget> {
    if (hint === null || hint === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        "The debug session did not provide a performance target hint",
        [
          "Specify --pid or --port explicitly.",
          "Use a protocol that exposes target information.",
        ],
      );
    }

    const runtime = normalizeRuntime(hint.runtime) ?? extras.runtime;
    const base: ResolveExtras = {
      ...(runtime === undefined ? {} : { runtime }),
      ...(extras.sessionId === undefined ? {} : { sessionId: extras.sessionId }),
      ...(extras.jdkHome === undefined ? {} : { jdkHome: extras.jdkHome }),
    };

    if (hint.launchPid !== undefined) {
      return this.byPid(hint.launchPid, base);
    }

    if (hint.cdpPort !== undefined) {
      const host = hint.host ?? "127.0.0.1";
      if (isLocalHost(host)) {
        const target = await this.byPort(hint.cdpPort, { ...base, runtime: runtime ?? "js" });
        return {
          ...target,
          cdpEndpoint: `ws://${host}:${hint.cdpPort}`,
          source: "endpoint",
        };
      }
      return this.remoteTarget({
        endpoint: `ws://${host}:${hint.cdpPort}`,
        host,
        runtime: runtime ?? "js",
        sessionId: extras.sessionId,
        kind: "cdp",
      });
    }

    if (hint.pprofEndpoint !== undefined) {
      return this.byEndpoint(hint.pprofEndpoint, { ...base, runtime: runtime ?? "go" });
    }

    if (hint.dotnetMonitorEndpoint !== undefined) {
      return this.byEndpoint(hint.dotnetMonitorEndpoint, { ...base, runtime: runtime ?? "dotnet" });
    }

    if (hint.jmxEndpoint !== undefined) {
      return this.remoteTarget({
        endpoint: hint.jmxEndpoint,
        host: hint.host,
        runtime: runtime ?? "jvm",
        sessionId: extras.sessionId,
        kind: "jmx",
      });
    }

    if (hint.port !== undefined) {
      return this.byPort(hint.port, {
        ...base,
        host: hint.host,
      });
    }

    if (hint.name !== undefined) {
      return this.byName(hint.name, base);
    }

    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "The target hint does not contain a PID, port or endpoint",
      [
        "Specify --pid explicitly.",
        "Enable the runtime endpoint (pprof / CDP) and retry.",
      ],
    );
  }

  /** Resolve by PID, enriching with procfs metadata and runtime detection */
  async byPid(pid: number, extras: ResolveExtras = {}): Promise<PerfTarget> {
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `Invalid PID: ${String(pid)}`,
        ["Provide a positive integer PID."],
      );
    }

    const [stat, status, cmdline, exe] = await Promise.all([
      this.proc.stat(pid),
      this.proc.status(pid),
      this.proc.cmdline(pid),
      this.proc.exe(pid),
    ]);

    let info: ProcessInfo | undefined;
    if (stat === null && status === null) {
      const processes = await this.discoverer.findProcesses();
      info = processes.find((candidate) => candidate.pid === pid);
      if (info === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidTarget,
          `Process ${pid} does not exist or is not accessible`,
          [
            "Verify the PID and that the current user can inspect the process.",
            "On Linux, check /proc/<pid> access.",
          ],
        );
      }
    }

    const cmdName = cmdline?.[0] === undefined ? undefined : path.basename(cmdline[0]);
    const name = status?.name ?? info?.name ?? cmdName;
    const runtime =
      extras.runtime ?? this.detectRuntime(name, cmdline, exe) ?? "unknown";
    const jdkHome =
      extras.jdkHome ??
      this.jdkHomeOverride ??
      (runtime === "jvm" ? await this.resolveJdkHome(pid, exe, cmdline) : undefined);

    return {
      pid,
      runtime,
      source: extras.source ?? "pid",
      ...(name === undefined ? {} : { name }),
      ...(stat?.startTime === undefined ? {} : { startTime: stat.startTime }),
      ...(status?.uid === undefined ? {} : { uid: status.uid }),
      ...(jdkHome === undefined ? {} : { jdkHome }),
      ...(extras.sessionId === undefined ? {} : { sessionId: extras.sessionId }),
    };
  }

  /** Resolve by listening port (local targets only) */
  async byPort(
    port: number,
    extras: ResolveExtras & { host?: string } = {},
  ): Promise<PerfTarget> {
    if (!Number.isInteger(port) || port <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `Invalid port: ${String(port)}`,
        ["Provide a positive integer port."],
      );
    }
    const host = extras.host ?? "127.0.0.1";
    if (!isLocalHost(host)) {
      throw new PerfError(
        PerfErrorCode.UnsupportedPlatform,
        `Port-based resolution only supports local targets (host: ${host})`,
        [
          "Use --jmx for a remote JVM, or run the analysis through the daemon.",
          "Go pprof and Node CDP endpoints can be passed with --endpoint.",
        ],
      );
    }

    const info = await this.discoverer.findProcessByPort(port);
    if (info === null) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `No process is listening on port ${port}`,
        [
          "Check that the target is running and the port is correct.",
          "On Linux, ensure lsof or ss is available for port lookup.",
        ],
      );
    }

    const target = await this.byPid(info.pid, { ...extras, source: "port" });
    return { ...target, source: "port" };
  }

  /** Resolve by process name (exactly one match required) */
  async byName(pattern: string, extras: ResolveExtras = {}): Promise<PerfTarget> {
    if (!pattern.trim()) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        "Process name pattern cannot be empty",
        ["Provide a non-empty process name."],
      );
    }
    const matches = await this.discoverer.findProcessByName(pattern);
    if (matches.length === 0) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `No process matches '${pattern}'`,
        ["Check the process name with `ps` and retry."],
      );
    }
    if (matches.length > 1) {
      const candidates = matches
        .slice(0, 10)
        .map((candidate) => `${candidate.pid} (${candidate.name})`)
        .join(", ");
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `Multiple processes match '${pattern}': ${candidates}`,
        ["Use --pid to select one process explicitly."],
      );
    }
    const match = matches[0];
    if (match === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `No process matches '${pattern}'`,
        ["Check the process name with `ps` and retry."],
      );
    }
    return this.byPid(match.pid, { ...extras, source: "name" });
  }

  /** List all targets matching a process name */
  async listByName(pattern: string): Promise<PerfTarget[]> {
    const matches = await this.discoverer.findProcessByName(pattern);
    const targets: PerfTarget[] = [];
    for (const match of matches) {
      try {
        targets.push(await this.byPid(match.pid, { source: "name" }));
      } catch {
        // Skip processes that exit during enumeration
      }
    }
    return targets;
  }

  /** Resolve an HTTP / CDP / SSH / jstatd endpoint (local or remote) */
  async byEndpoint(endpoint: string, extras: ResolveExtras = {}): Promise<PerfTarget> {
    const trimmed = endpoint.trim();
    // Non-URL remote schemes never resolve through local port lookup.
    if (trimmed.startsWith("ssh://")) {
      return this.remoteTarget({
        endpoint: trimmed,
        runtime: extras.runtime ?? "unknown",
        sessionId: extras.sessionId,
        kind: "ssh",
      });
    }
    if (trimmed.startsWith("jstatd://") || /^\d+@[^:/]+(?::\d+)?$/.test(trimmed)) {
      return this.remoteTarget({
        endpoint: trimmed,
        runtime: extras.runtime ?? "jvm",
        sessionId: extras.sessionId,
        kind: "jmx",
      });
    }
    if (trimmed.startsWith("service:jmx:")) {
      return this.remoteTarget({
        endpoint: trimmed,
        runtime: extras.runtime ?? "jvm",
        sessionId: extras.sessionId,
        kind: "jmx",
      });
    }
    if (trimmed.startsWith("dotnet-monitor://")) {
      const rest = trimmed.slice("dotnet-monitor://".length).replace(/\/+$/, "");
      const authority = rest.split("/")[0] ?? "127.0.0.1";
      const host = authority.split(":")[0] ?? "127.0.0.1";
      const authorityWithPort = /:\d+$/.test(authority) ? authority : `${authority}:52323`;
      return this.remoteTarget({
        endpoint: `http://${authorityWithPort}`,
        host,
        runtime: extras.runtime ?? "dotnet",
        sessionId: extras.sessionId,
        kind: "dotnet-monitor",
      });
    }
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `Invalid endpoint URL: '${endpoint}'`,
        ["Use a full URL such as http://127.0.0.1:6060/debug/pprof/."],
      );
    }

    const kind = this.endpointKind(url);
    const host = url.hostname;
    const port =
      url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);

    if (extras.runtime === "dotnet") {
      if (!isLocalHost(host)) {
        return this.remoteTarget({
          endpoint,
          host,
          runtime: "dotnet",
          sessionId: extras.sessionId,
          kind: "dotnet-monitor",
        });
      }
      const local = await this.byPort(port, { ...extras, runtime: "dotnet" });
      return {
        ...local,
        source: "endpoint",
        dotnetMonitorEndpoint: endpoint,
      };
    }

    if (!isLocalHost(host)) {
      return this.remoteTarget({
        endpoint,
        host,
        runtime: extras.runtime ?? (kind === "cdp" ? "js" : "go"),
        sessionId: extras.sessionId,
        kind,
      });
    }

    const target = await this.byPort(port, {
      ...extras,
      runtime: extras.runtime ?? (kind === "cdp" ? "js" : "go"),
    });
    return {
      ...target,
      source: "endpoint",
      ...(kind === "cdp" ? { cdpEndpoint: endpoint } : { pprofEndpoint: endpoint }),
    };
  }

  /** Verify that a target still refers to the same process (PID reuse check) */
  async validate(target: PerfTarget): Promise<void> {
    if (target.remote === true || target.pid <= 0) {
      return;
    }
    const stat = await this.proc.stat(target.pid);
    if (stat === null) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `Process ${target.pid} has exited`,
        ["Re-resolve the target before sampling."],
      );
    }
    if (
      target.startTime !== undefined &&
      stat.startTime !== undefined &&
      stat.startTime !== target.startTime
    ) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `PID ${target.pid} was reused by another process`,
        [
          "Re-resolve the target; the original process exited.",
          "Use --pid with a fresh value.",
        ],
      );
    }
  }

  private async remoteTarget(options: {
    endpoint: string;
    host?: string;
    runtime: PerfRuntime;
    sessionId?: string;
    kind?: "cdp" | "jmx" | "pprof" | "ssh" | "dotnet-monitor";
  }): Promise<PerfTarget> {
    const kind = options.kind ?? this.endpointKindSafe(options.endpoint);
    return {
      pid: 0,
      runtime: options.runtime,
      source: "endpoint",
      remote: true,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(kind === "cdp"
        ? { cdpEndpoint: options.endpoint }
        : kind === "jmx"
          ? { jmxEndpoint: options.endpoint }
          : kind === "ssh"
            ? { sshEndpoint: options.endpoint }
            : kind === "dotnet-monitor"
              ? { dotnetMonitorEndpoint: options.endpoint }
              : { pprofEndpoint: options.endpoint }),
    };
  }

  private endpointKind(url: URL): "cdp" | "pprof" {
    if (url.protocol === "ws:" || url.protocol === "wss:") {
      return "cdp";
    }
    return url.pathname.includes("/pprof") ? "pprof" : "pprof";
  }

  private endpointKindSafe(
    endpoint: string,
  ): "cdp" | "jmx" | "pprof" | "ssh" | "dotnet-monitor" {
    if (endpoint.startsWith("ws://") || endpoint.startsWith("wss://")) {
      return "cdp";
    }
    if (endpoint.startsWith("ssh://")) {
      return "ssh";
    }
    if (endpoint.startsWith("dotnet-monitor://")) {
      return "dotnet-monitor";
    }
    if (
      endpoint.startsWith("service:jmx:") ||
      endpoint.includes("jmx") ||
      endpoint.startsWith("jstatd://") ||
      /^\d+@[^:/]+(?::\d+)?$/.test(endpoint.trim())
    ) {
      return "jmx";
    }
    return "pprof";
  }

  private detectRuntime(
    name: string | undefined,
    cmdline: string[] | null,
    exe: string | null,
  ): PerfRuntime | undefined {
    const haystack = `${name ?? ""} ${exe ?? ""} ${(cmdline ?? []).join(" ")}`.toLowerCase();
    if (haystack.trim() === "") {
      return undefined;
    }
    if (/\bjava\b|kotlin|scala|jdk/.test(haystack)) {
      return "jvm";
    }
    if (/\bdotnet\b|\bclr\b|\bw3wp\b/.test(haystack)) {
      return "dotnet";
    }
    if (/\bruby\b|\bbundle\b|\brails\b|\bpuma\b|\bsidekiq\b|\bunicorn\b/.test(haystack)) {
      return "ruby";
    }
    if (/\bphp\b|php-fpm|\bcomposer\b|\bartisan\b/.test(haystack)) {
      return "php";
    }
    if (/\brustc?\b|\bcargo\b/.test(haystack)) {
      return "rust";
    }
    if (/python/.test(haystack)) {
      return "python";
    }
    if (/\bnode\b|nodejs/.test(haystack)) {
      return "js";
    }
    if (/\bgo\b|golang/.test(haystack)) {
      return "go";
    }
    return "native";
  }

  private async resolveJdkHome(
    pid: number,
    exe: string | null,
    cmdline: string[] | null,
  ): Promise<string | undefined> {
    const fromPath = deriveJdkHome(exe ?? cmdline?.[0]);
    if (fromPath !== undefined) {
      return fromPath;
    }
    const env = await this.proc.environ(pid);
    const fromEnv = env?.["JAVA_HOME"];
    if (fromEnv !== undefined && fromEnv.trim() !== "") {
      return fromEnv;
    }
    const fallback = process.env["JAVA_HOME"];
    return fallback === undefined || fallback.trim() === "" ? undefined : fallback;
  }
}

function deriveJdkHome(candidate: string | undefined): string | undefined {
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