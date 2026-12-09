/**
 * Go pprof toolchain helpers
 *
 * Fetches profiles over HTTP from net/http/pprof endpoints and renders
 * them with the local `go tool pprof` when available. Fetching needs no
 * local privileges and works for remote targets; only the optional
 * rendering step requires the Go toolchain.
 */

import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { PerfTarget } from "../types/index.js";

/** Options for pprof endpoint resolution */
export interface ResolvePprofOptions {
  endpoint?: string;
  toolPaths?: Record<string, string>;
}

/** Options for fetching a pprof profile */
export interface FetchPprofOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
}

const DEFAULT_ENDPOINT = "http://127.0.0.1:6060/debug/pprof/";

/** Fail when the target cannot provide pprof data */
export function ensurePprofTarget(target: PerfTarget): void {
  if (target.remote === true && target.pid === 0 && !target.pprofEndpoint) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "Remote Go targets require a pprof HTTP endpoint",
      [
        "Pass --endpoint http://host:port/debug/pprof/ explicitly.",
        "Enable net/http/pprof in the target program.",
      ],
    );
  }
  if (
    target.runtime !== "go" &&
    target.runtime !== "rust" &&
    target.runtime !== "native" &&
    target.runtime !== "unknown" &&
    target.pprofEndpoint === undefined
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a Go process (runtime: ${target.runtime})`,
      [
        "Use the matching profiler for the target runtime.",
        "Pass an explicit --endpoint for remote Go targets.",
      ],
    );
  }
}

/** Resolve the effective pprof base endpoint for a target */
export function resolvePprofEndpoint(
  target?: PerfTarget,
  options: ResolvePprofOptions = {},
): string {
  const explicit =
    options.endpoint ??
    target?.pprofEndpoint ??
    process.env["DEBUGGER_PERF_GO_PPROF_ENDPOINT"];
  if (explicit !== undefined && explicit.trim() !== "") {
    return explicit.endsWith("/") ? explicit : `${explicit}/`;
  }
  return DEFAULT_ENDPOINT;
}

/** Check whether a pprof endpoint responds to HTTP */
export async function probePprofEndpoint(
  endpoint: string,
  timeout = 5000,
): Promise<boolean> {
  const url = endpoint.endsWith("/")
    ? `${endpoint}heap?debug=1`
    : `${endpoint}/heap?debug=1`;
  try {
    const response = await fetchUrl(url, timeout);
    return response.length > 0;
  } catch {
    return false;
  }
}

function fetchUrl(url: string, timeout: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.get(url, { timeout }, (response) => {
      if (
        (response.statusCode ?? 0) >= 400 ||
        (response.statusCode ?? 0) < 200
      ) {
        reject(
          new Error(`pprof endpoint returned HTTP ${response.statusCode}`),
        );
        response.resume();
        return;
      }
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        resolve(Buffer.concat(chunks));
      });
      response.on("error", reject);
    });
    request.on("timeout", () => {
      request.destroy(new Error(`pprof fetch timed out after ${timeout}ms`));
    });
    request.on("error", reject);
  });
}

/** Fetch a pprof profile body and store it in a temp file */
export async function fetchPprofProfile(
  endpoint: string,
  profile: string,
  options: FetchPprofOptions = {},
): Promise<{ file: string; bytes: number }> {
  const timeout = options.timeout ?? 30000;
  const maxBytes = options.maxOutputBytes ?? 16 * 1024 * 1024;
  const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
  const body = await fetchUrl(`${base}${profile}`, timeout).catch(
    (error: unknown) => {
      throw new PerfError(
        PerfErrorCode.AttachFailed,
        `Failed to fetch pprof profile '${profile}': ${(error as Error).message}`,
        [
          "Check that net/http/pprof is enabled on the target.",
          "Verify the endpoint is reachable from this host.",
        ],
        { cause: error },
      );
    },
  );
  if (body.byteLength === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `pprof profile '${profile}' was empty`,
      ["Check that the target exposes the requested profile type."],
    );
  }
  if (body.byteLength > maxBytes) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `pprof profile '${profile}' exceeds the output limit (${body.byteLength} bytes)`,
      ["Increase maxOutputBytes or shorten the sampling duration."],
    );
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pprof-"));
  const file = path.join(
    dir,
    `${profile.replace(/[^A-Za-z0-9_.-]+/g, "_")}.pprof`,
  );
  await fs.writeFile(file, body);
  return { file, bytes: body.byteLength };
}

/** Fetch a text-mode pprof view such as goroutine?debug=1 */
export async function fetchPprofText(
  endpoint: string,
  view: string,
  options: FetchPprofOptions = {},
): Promise<string> {
  const timeout = options.timeout ?? 30000;
  const maxBytes = options.maxOutputBytes ?? 16 * 1024 * 1024;
  const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
  const body = await fetchUrl(`${base}${view}`, timeout).catch(
    (error: unknown) => {
      throw new PerfError(
        PerfErrorCode.AttachFailed,
        `Failed to fetch pprof view '${view}': ${(error as Error).message}`,
        [
          "Check that net/http/pprof is enabled on the target.",
          "Verify the endpoint is reachable from this host.",
        ],
        { cause: error },
      );
    },
  );
  if (body.byteLength > maxBytes) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `pprof view '${view}' exceeds the output limit`,
      ["Increase maxOutputBytes and retry."],
    );
  }
  return body.toString("utf8");
}

/** Render a fetched profile with the local `go tool pprof` */
export async function renderPprofTop(
  profileFile: string,
  options: {
    top?: number;
    timeout?: number;
    toolPaths?: Record<string, string>;
    runner?: ExternalCommandRunner;
  } = {},
): Promise<string> {
  const executable = resolveExecutable("go", {
    ...(options.toolPaths === undefined
      ? {}
      : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'go' was not found",
      [
        "Install the Go toolchain to render pprof profiles locally.",
        'Set plugins.perf.toolPaths["go"] explicitly.',
      ],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    ["tool", "pprof", "-top", `-nodecount=${options.top ?? 20}`, profileFile],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `go tool pprof failed${detail === "" ? "" : `: ${detail}`}`,
      ["Check that the fetched profile file is valid."],
    );
  }
  return result.stdout;
}
