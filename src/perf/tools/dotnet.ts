/**
 * .NET diagnostic toolchain helpers
 *
 * dotnet-trace / counters / dump / gcdump cover local diagnostics over
 * EventPipe and the diagnostics socket. dotnet-monitor provides the same
 * data over HTTP for remote and containerized targets.
 */

import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../runners/executable.js";
import { readArtifactText } from "../store/artifacts.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { PerfTarget } from "../types/index.js";

/** API key environment variable for dotnet-monitor */
export const DOTNET_MONITOR_KEY_ENV = "DEBUGGER_PERF_DOTNET_MONITOR_KEY";

/** Options for .NET tool resolution */
export interface DotnetToolOptions {
  timeout?: number;
  toolPaths?: Record<string, string>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** Options for dotnet-monitor HTTP calls */
export interface DotnetMonitorOptions {
  apiKey?: string;
  timeoutMs?: number;
  toolPaths?: Record<string, string>;
}

/** Fail when the target is not a .NET process */
export function ensureDotnetTarget(target: PerfTarget): void {
  if (
    target.remote === true &&
    target.pid === 0 &&
    target.dotnetMonitorEndpoint === undefined
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "Remote .NET targets require a dotnet-monitor endpoint",
      [
        "Pass --endpoint dotnet-monitor://host:port.",
        "Run dotnet-monitor beside the target and expose its HTTP port.",
      ],
    );
  }
  if (
    target.runtime !== "dotnet" &&
    target.runtime !== "native" &&
    target.runtime !== "unknown" &&
    target.dotnetMonitorEndpoint === undefined
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a .NET process (runtime: ${target.runtime})`,
      [
        "Pass --runtime dotnet explicitly when the process name is ambiguous.",
        "Use the matching profiler for the target runtime.",
      ],
    );
  }
}

function ensureExecutable(name: string, options: DotnetToolOptions): string {
  const executable = resolveExecutable(name, {
    ...(options.toolPaths === undefined
      ? {}
      : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      `Executable '${name}' was not found`,
      [
        `Install it with 'dotnet tool install -g ${name}'.`,
        `Set plugins.perf.toolPaths["${name}"] explicitly.`,
        "Or configure a dotnet-monitor endpoint for HTTP-based collection.",
      ],
    );
  }
  return executable;
}

function monitorBase(endpoint: string): string {
  return endpoint.endsWith("/") ? endpoint.slice(0, -1) : endpoint;
}

function fetchMonitor(
  endpoint: string,
  requestPath: string,
  options: DotnetMonitorOptions,
): Promise<Buffer> {
  const url = `${monitorBase(endpoint)}${requestPath}`;
  const timeout = options.timeoutMs ?? 30_000;
  const apiKey = options.apiKey ?? process.env[DOTNET_MONITOR_KEY_ENV];
  const headers: Record<string, string> = {};
  if (apiKey !== undefined && apiKey !== "") {
    headers["Authorization"] = `Bearer ${apiKey}`;
    headers["X-ApiKey"] = apiKey;
  }
  return new Promise<Buffer>((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(
        new PerfError(
          PerfErrorCode.InvalidTarget,
          `Invalid dotnet-monitor endpoint: '${endpoint}'`,
          ["Use dotnet-monitor://host:port or http://host:port."],
          { cause: error },
        ),
      );
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.get(url, { headers, timeout }, (response) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 400) {
        response.resume();
        reject(
          new PerfError(
            status === 401 || status === 403
              ? PerfErrorCode.PermissionDenied
              : PerfErrorCode.AttachFailed,
            `dotnet-monitor returned HTTP ${status} for ${requestPath}`,
            [
              "Check the API key configuration (DEBUGGER_PERF_DOTNET_MONITOR_KEY).",
              "Verify the endpoint is reachable from this host.",
            ],
          ),
        );
        return;
      }
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => resolve(Buffer.concat(chunks)));
      response.on("error", reject);
    });
    request.on("timeout", () => {
      request.destroy(
        new Error(`dotnet-monitor request timed out after ${timeout}ms`),
      );
    });
    request.on("error", (error: Error) => {
      reject(
        new PerfError(
          PerfErrorCode.AttachFailed,
          `Failed to reach dotnet-monitor: ${error.message}`,
          [
            "Verify the endpoint host and port.",
            "In containers, share the diagnostics port or use dotnet-monitor.",
          ],
          { cause: error },
        ),
      );
    });
  });
}

/** Probe a dotnet-monitor endpoint */
export async function probeDotnetMonitor(
  endpoint: string,
  options: DotnetMonitorOptions = {},
): Promise<{ enabled: boolean; version?: string }> {
  try {
    const body = await fetchMonitor(endpoint, "/info", options);
    const text = body.toString("utf8").trim();
    let version: string | undefined;
    try {
      const parsed = JSON.parse(text) as {
        version?: string;
        productVersion?: string;
      };
      version = parsed.version ?? parsed.productVersion;
    } catch {
      version = text === "" ? undefined : text.slice(0, 80);
    }
    return {
      enabled: true,
      ...(version === undefined ? {} : { version }),
    };
  } catch {
    return { enabled: false };
  }
}

function tempFile(name: string): string {
  return path.join(
    os.tmpdir(),
    `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
}

function durationArg(
  durationMs: number | undefined,
  fallbackSeconds: number,
): string {
  const seconds = Math.max(
    1,
    Math.round((durationMs ?? fallbackSeconds * 1000) / 1000),
  );
  const hh = String(Math.floor(seconds / 3600)).padStart(2, "0");
  const mm = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/** Collect an EventPipe trace, preferring dotnet-trace and falling back to dotnet-monitor */
export async function collectDotnetTrace(
  target: PerfTarget,
  options: DotnetToolOptions & {
    durationMs?: number;
    outputFile?: string;
    format?: "speedscope" | "nettrace";
  } = {},
): Promise<{
  file: string;
  format: "speedscope" | "nettrace";
  rawFile?: string;
}> {
  ensureDotnetTarget(target);
  const format = options.format ?? "speedscope";
  const file = options.outputFile ?? `${tempFile("dotnet-trace")}.nettrace`;
  const executable = resolveExecutable("dotnet-trace", {
    ...(options.toolPaths === undefined
      ? {}
      : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable !== undefined) {
    const runner = options.runner ?? new LocalCommandRunner();
    const result = await runner.run(
      executable,
      [
        "collect",
        "--process-id",
        String(target.pid),
        "--format",
        format,
        "--output",
        file,
        "--duration",
        durationArg(options.durationMs, 5),
      ],
      {
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        rawArgs: true,
      },
    );
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `dotnet-trace failed${detail === "" ? "" : `: ${detail}`}`,
        [
          "Verify the target PID and that the diagnostics socket is reachable.",
          "In containers, share /tmp or set DOTNET_DiagnosticPorts.",
        ],
      );
    }
    if (format === "speedscope") {
      // dotnet-trace writes nettrace to --output and converts it with
      // Path.ChangeExtension(output, ".speedscope.json") next to it.
      const base = path.basename(file);
      const dot = base.lastIndexOf(".");
      const stem = dot <= 0 ? base : base.slice(0, dot);
      const changed = path.join(path.dirname(file), `${stem}.speedscope.json`);
      const candidates =
        changed === `${file}.speedscope.json`
          ? [changed]
          : [changed, `${file}.speedscope.json`];
      let converted: string | undefined;
      for (const candidate of candidates) {
        const found =
          options.runner === undefined
            ? await fs.access(candidate).then(
                () => true,
                () => false,
              )
            : (await runner.run("test", ["-f", candidate])).exitCode === 0;
        if (found) {
          converted = candidate;
          break;
        }
      }
      if (converted !== undefined) {
        if (options.outputFile === undefined) {
          return { file: converted, format: "speedscope", rawFile: file };
        }
        if (options.runner === undefined) {
          await fs.copyFile(converted, options.outputFile);
        } else {
          await runner.run("sh", [
            "-c",
            `cp '${converted.replaceAll("'", `'"'"'`)}' '${options.outputFile.replaceAll("'", `'"'"'`)}'`,
          ]);
        }
        return { file: options.outputFile, format: "speedscope" };
      }
      const head = await readArtifactText(options.runner, file)
        .then((value) => value.slice(0, 32))
        .catch(() => "");
      if (head.startsWith("Nettrace") || head.includes("FastSerialization")) {
        return { file, format: "nettrace" };
      }
    }
    return { file, format };
  }
  if (target.dotnetMonitorEndpoint === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'dotnet-trace' was not found",
      [
        "Install it with 'dotnet tool install -g dotnet-trace'.",
        "Or configure a dotnet-monitor endpoint for HTTP-based traces.",
      ],
    );
  }
  const seconds = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const body = await fetchMonitor(
    target.dotnetMonitorEndpoint,
    `/trace?durationSeconds=${seconds}`,
    options,
  );
  await fs.writeFile(file, body);
  return { file, format: "nettrace" };
}

/** Collect runtime counters as JSON or CSV text */
export async function collectDotnetCounters(
  target: PerfTarget,
  options: DotnetToolOptions & {
    durationMs?: number;
    counters?: string[];
  } = {},
): Promise<{ text: string; file?: string; prometheus?: boolean }> {
  ensureDotnetTarget(target);
  const executable = resolveExecutable("dotnet-counters", {
    ...(options.toolPaths === undefined
      ? {}
      : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable !== undefined) {
    const file = `${tempFile("dotnet-counters")}.json`;
    const runner = options.runner ?? new LocalCommandRunner();
    const args = [
      "collect",
      "--process-id",
      String(target.pid),
      "--format",
      "json",
      "--output",
      file,
      "--duration",
      durationArg(options.durationMs, 5),
    ];
    if (options.counters !== undefined && options.counters.length > 0) {
      args.push("--counters", options.counters.join(","));
    }
    const result = await runner.run(executable, args, {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `dotnet-counters failed${detail === "" ? "" : `: ${detail}`}`,
        ["Verify the target PID and diagnostics socket access."],
      );
    }
    let text: string;
    try {
      text = await readArtifactText(options.runner, file);
    } catch {
      return { text: result.stdout, file };
    }
    // dotnet-counters may still be flushing when the process exits; retry
    // briefly until the JSON document is complete.
    if (text.trim().includes('"Events"')) {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        try {
          JSON.parse(text);
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
          try {
            text = await readArtifactText(options.runner, file);
          } catch {
            break;
          }
        }
      }
    }
    return { text: text.trim() === "" ? result.stdout : text, file };
  }
  if (target.dotnetMonitorEndpoint === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'dotnet-counters' was not found",
      [
        "Install it with 'dotnet tool install -g dotnet-counters'.",
        "Or configure a dotnet-monitor endpoint for HTTP metrics.",
      ],
    );
  }
  const body = await fetchMonitor(
    target.dotnetMonitorEndpoint,
    "/metrics",
    options,
  );
  return { text: body.toString("utf8"), prometheus: true };
}

/** Collect a full process dump (pauses the target) */
export async function collectDotnetDump(
  target: PerfTarget,
  options: DotnetToolOptions & { outputFile?: string } = {},
): Promise<{ file: string }> {
  ensureDotnetTarget(target);
  const executable = ensureExecutable("dotnet-dump", options);
  const file = options.outputFile ?? `${tempFile("dotnet-dump")}.dmp`;
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    ["collect", "--process-id", String(target.pid), "--output", file],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `dotnet-dump collect failed${detail === "" ? "" : `: ${detail}`}`,
      ["Verify the target PID and diagnostics socket access."],
    );
  }
  return { file };
}

/** Collect a GC dump (object type statistics) */
export async function collectDotnetGcDump(
  target: PerfTarget,
  options: DotnetToolOptions & { outputFile?: string } = {},
): Promise<{ file: string }> {
  ensureDotnetTarget(target);
  const executable = ensureExecutable("dotnet-gcdump", options);
  const file = options.outputFile ?? `${tempFile("dotnet-gcdump")}.gcdump`;
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    ["collect", "--process-id", String(target.pid), "--output", file],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `dotnet-gcdump failed${detail === "" ? "" : `: ${detail}`}`,
      ["Verify the target PID and diagnostics socket access."],
    );
  }
  return { file };
}

/** Run SOS commands against a dump file with dotnet-dump analyze */
export async function analyzeDotnetDump(
  file: string,
  commands: string[],
  options: DotnetToolOptions = {},
): Promise<string> {
  const executable = ensureExecutable("dotnet-dump", options);
  const args = ["analyze", file];
  for (const command of commands) {
    args.push("-c", command);
  }
  args.push("-c", "exit");
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `dotnet-dump analyze failed${detail === "" ? "" : `: ${detail}`}`,
      ["Check that the dump file is valid and matches the SDK version."],
    );
  }
  return result.stdout;
}
