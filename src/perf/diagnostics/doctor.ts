/**
 * Perf preflight doctor
 *
 * Performs zero-sampling checks: platform support, tool availability,
 * kernel permission knobs and configuration sources. It never runs a
 * profiler, so it is safe to call on production targets.
 */

import fs from "node:fs";
import process from "node:process";
import { getPerfTool, listPerfToolNames } from "../registry.js";
import { readPerfEventParanoid, readPtraceScope } from "../tools/proc.js";
import type { PerfRuntime, PerfTarget } from "../types/index.js";
import type { PerfConfig } from "../../types/config.js";
import { PERF_SCHEMA_VERSION } from "../schema.js";

/** Status of a doctor check */
export type DoctorStatus = "ok" | "warn" | "fail" | "skip";

/** A single preflight check */
export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
  fix?: string;
}

/** Tool availability snapshot */
export interface DoctorToolStatus {
  name: string;
  available: boolean;
  path?: string;
  reason?: string;
  overhead?: string;
  suggestions: string[];
}

/** Configuration provenance summary */
export interface DoctorConfigInfo {
  sources: string[];
  toolPaths: Record<string, string>;
  jdkHome?: string;
  outputDir: string;
  allowDestructive: boolean;
}

/** Doctor report */
export interface DoctorReport {
  schemaVersion: number;
  generatedAt: string;
  platform: string;
  runtime: PerfRuntime;
  target?: PerfTarget;
  checks: DoctorCheck[];
  tools: DoctorToolStatus[];
  config: DoctorConfigInfo;
  suggestions: string[];
}

/** Options for runDoctor */
export interface DoctorOptions {
  target?: PerfTarget;
  config?: Partial<PerfConfig>;
  /** Override platform for tests */
  platform?: string;
}

const RUNTIME_TOOLS: Record<PerfRuntime, string[]> = {
  jvm: ["jps", "jmap", "jstack", "jstat", "jcmd", "jfr", "async-profiler"],
  go: ["go-pprof"],
  python: ["py-spy"],
  js: ["node-prof", "node-report"],
  rust: ["cargo"],
  dotnet: ["dotnet-trace", "dotnet-counters", "dotnet-dump", "dotnet-gcdump"],
  ruby: ["rbspy", "stackprof", "ruby-prof", "memory_profiler"],
  php: ["phpspy"],
  native: ["perf", "valgrind", "strace", "ltrace", "bpftrace", "heaptrack"],  unknown: ["perf", "valgrind", "jps", "py-spy", "node-prof"],
};

const PERF_ENV_KEYS = [
  "DEBUGGER_PERF_JDK_HOME",
  "DEBUGGER_PERF_GO_PPROF_ENDPOINT",
  "DEBUGGER_PERF_JMX_ENDPOINT",
  "DEBUGGER_PERF_DOTNET_MONITOR",
  "DEBUGGER_PERF_TIMEOUT",
  "DEBUGGER_PERF_SAMPLE_INTERVAL",
  "DEBUGGER_PERF_OUTPUT_DIR",
  "DEBUGGER_PERF_ALLOW_DESTRUCTIVE",
  "DEBUGGER_PERF_KEEP_ARTIFACTS",
  "DEBUGGER_PERF_REDACT",
  "DEBUGGER_PERF_USE_DAEMON",
];

function platformCheck(platform: string): DoctorCheck {
  const supported = ["linux", "darwin", "win32"];
  if (supported.includes(platform)) {
    return {
      name: "platform",
      status: "ok",
      detail: `${platform} is supported by the perf domain`,
    };
  }
  return {
    name: "platform",
    status: "fail",
    detail: `${platform} is not supported`,
    fix: "Run on Linux, macOS or Windows, or use a remote daemon/SSH target.",
  };
}

function describeConfig(): DoctorConfigInfo {
  const sources = ["defaults"];
  if (fs.existsSync(".debugger.toml")) {
    sources.push(".debugger.toml");
  }
  const envKeys = PERF_ENV_KEYS.filter((key) => process.env[key] !== undefined);
  if (envKeys.length > 0) {
    sources.push(...envKeys.map((key) => `env:${key}`));
  }
  return {
    sources,
    toolPaths: {},
    outputDir: ".",
    allowDestructive: false,
  };
}

/** Run zero-sampling preflight checks for a target or the host */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const config = options.config ?? {};
  const platform = options.platform ?? process.platform;
  const runtime = options.target?.runtime ?? "unknown";
  const defaultToolNames = RUNTIME_TOOLS["unknown"] ?? [];
  const toolNames: string[] =
    options.target === undefined
      ? defaultToolNames
      : RUNTIME_TOOLS[runtime] ?? defaultToolNames;

  const checks: DoctorCheck[] = [platformCheck(platform)];
  const suggestions: string[] = [];

  const registryNames = listPerfToolNames();
  const missingFromRegistry = toolNames.filter((name) => !registryNames.includes(name));
  if (missingFromRegistry.length > 0) {
    checks.push({
      name: "registry",
      status: "warn",
      detail: `Tools not registered: ${missingFromRegistry.join(", ")}`,
      fix: "Register these tools or update plugins.perf.toolPaths.",
    });
  } else {
    checks.push({
      name: "registry",
      status: "ok",
      detail: `${toolNames.length} tool(s) registered for ${runtime}`,
    });
  }

  const toolPaths = config.toolPaths ?? {};
  const tools: DoctorToolStatus[] = [];
  for (const name of toolNames) {
    const tool = getPerfTool(name);
    if (tool === undefined) {
      tools.push({
        name,
        available: false,
        reason: "not registered",
        suggestions: [`Register '${name}' for ${runtime} targets.`],
      });
      continue;
    }
    try {
      const availability = await tool.check({
        ...(config.toolPaths === undefined ? {} : { toolPaths: config.toolPaths }),
        ...(config.jdkHome === undefined ? {} : { jdkHome: config.jdkHome }),
      });
      tools.push({
        name,
        available: availability.available,
        ...(availability.path === undefined ? {} : { path: availability.path }),
        ...(availability.reason === undefined ? {} : { reason: availability.reason }),
        overhead: tool.overhead,
        suggestions: availability.suggestions,
      });
      if (!availability.available) {
        suggestions.push(...availability.suggestions);
      }
    } catch (error) {
      tools.push({
        name,
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        overhead: tool.overhead,
        suggestions: [`Verify '${name}' can be executed by the current user.`],
      });
    }
  }

  const availableTools = tools.filter((entry) => entry.available);
  if (availableTools.length === 0) {
    checks.push({
      name: "tools",
      status: "fail",
      detail: `No ${runtime} tools are available`,
      fix: "Install at least one profiling tool or set plugins.perf.toolPaths.",
    });
  } else if (availableTools.length < tools.length) {
    checks.push({
      name: "tools",
      status: "warn",
      detail: `${availableTools.length}/${tools.length} ${runtime} tools available`,
      fix: "Install the missing tools or set plugins.perf.toolPaths.",
    });
  } else {
    checks.push({
      name: "tools",
      status: "ok",
      detail: `All ${tools.length} ${runtime} tools are available`,
    });
  }

  if (platform === "linux") {
    const paranoid = await readPerfEventParanoid();
    if (paranoid === undefined) {
      checks.push({
        name: "perf_event_paranoid",
        status: "skip",
        detail: "kernel.perf_event_paranoid is not readable",
      });
    } else if (paranoid > 1) {
      checks.push({
        name: "perf_event_paranoid",
        status: "warn",
        detail: `kernel.perf_event_paranoid=${paranoid} restricts unprivileged sampling`,
        fix: "Run with CAP_PERFMON/root or ask an administrator to lower the value to 1.",
      });
    } else {
      checks.push({
        name: "perf_event_paranoid",
        status: "ok",
        detail: `kernel.perf_event_paranoid=${paranoid}`,
      });
    }

    const ptraceScope = await readPtraceScope();
    if (ptraceScope !== undefined && ptraceScope > 1) {
      checks.push({
        name: "ptrace_scope",
        status: "warn",
        detail: `kernel.yama.ptrace_scope=${ptraceScope} restricts attach-based tools`,
        fix: "Grant CAP_SYS_PTRACE or lower ptrace_scope for attach-based profilers.",
      });
    } else if (ptraceScope !== undefined && ptraceScope === 1) {
      // Scope 1 still denies attach to non-descendant targets; a spawned
      // tracer is only ever a sibling of an arbitrary PID.
      checks.push({
        name: "ptrace_scope",
        status: "warn",
        detail: `kernel.yama.ptrace_scope=1 allows attach only to descendant targets`,
        fix: "Attach to profiler-launched processes, run with CAP_SYS_PTRACE, or prefer launch-wrapped profilers.",
      });
    } else if (ptraceScope !== undefined) {
      checks.push({
        name: "ptrace_scope",
        status: "ok",
        detail: `kernel.yama.ptrace_scope=${ptraceScope}`,
      });
    }

    const tracefsRoots = [
      "/sys/kernel/tracing/events",
      "/sys/kernel/debug/tracing/events",
    ];
    const tracefs = tracefsRoots.find((root) => fs.existsSync(root));
    if (tracefs === undefined) {
      checks.push({
        name: "tracefs",
        status: "warn",
        detail: "tracefs events directory is not readable; trace-cmd / perf trace may fail",
        fix: "Mount tracefs at /sys/kernel/tracing (or /sys/kernel/debug/tracing) and grant CAP_SYS_ADMIN.",
      });
    } else {
      checks.push({
        name: "tracefs",
        status: "ok",
        detail: `tracefs available at ${tracefs.replace(/\/events$/, "")}`,
      });
    }

    if (!fs.existsSync("/sys/kernel/btf/vmlinux")) {
      checks.push({
        name: "btf",
        status: "warn",
        detail: "kernel BTF (/sys/kernel/btf/vmlinux) is unavailable; bpftrace/bcc require CONFIG_DEBUG_INFO_BTF",
        fix: "Use a BTF-enabled kernel or fall back to perf trace / strace.",
      });
    }
  }

  if (options.target !== undefined) {
    checks.push({
      name: "target",
      status: "ok",
      detail: `PID ${options.target.pid} resolved as ${runtime}`,
    });
  }

  const configInfo: DoctorConfigInfo = {
    sources: describeConfig().sources,
    toolPaths,
    ...(config.jdkHome === undefined ? {} : { jdkHome: config.jdkHome }),
    outputDir: config.outputDir ?? ".",
    allowDestructive: config.allowDestructive ?? false,
  };

  if (config.jdkHome === undefined && runtime === "jvm") {
    checks.push({
      name: "jdkHome",
      status: "warn",
      detail: "plugins.perf.jdkHome is not set; JDK tools are resolved from PATH",
      fix: "Set plugins.perf.jdkHome to the JDK matching the target JVM.",
    });
  }

  const uniqueSuggestions = [...new Set(suggestions)].slice(0, 10);
  return {
    schemaVersion: PERF_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    platform,
    runtime,
    ...(options.target === undefined ? {} : { target: options.target }),
    checks,
    tools,
    config: configInfo,
    suggestions: uniqueSuggestions,
  };
}
