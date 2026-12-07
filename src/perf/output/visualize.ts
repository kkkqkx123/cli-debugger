/**
 * Visualization - one-click rendering of sampled profiles
 *
 * foldedStacks is the universal interchange format: inferno or
 * flamegraph.pl turn it into SVG flame graphs, foldedToSpeedscope turns
 * it into speedscope sampled profiles, and go tool pprof -http renders
 * interactive graphs from raw pprof files.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";

/** Options for flame-graph rendering */
export interface RenderFlameOptions {
  toolPaths?: Record<string, string>;
  outFile?: string;
  title?: string;
  timeout?: number;
}

/** Options for speedscope conversion */
export interface SpeedscopeOptions {
  name?: string;
  outFile?: string;
}

/** Options for pprof -http serving */
export interface PprofHttpOptions {
  port?: number;
  toolPaths?: Record<string, string>;
}

/** A speedscope sampled profile document */
export interface SpeedscopeDocument {
  $schema: string;
  profiles: Array<{
    type: string;
    name: string;
    unit: string;
    startValue: number;
    endValue: number;
    samples: number[][];
    weights: number[];
    frames: Array<{ name: string; file?: string; line?: number }>;
  }>;
  shared: { frames: Array<{ name: string }> };
  activeProfileIndex: number;
}

/** Convert folded stacks into a speedscope sampled profile */
export function foldedToSpeedscope(
  foldedStacks: string[] | string,
  options: { name?: string } = {},
): SpeedscopeDocument {
  const lines = Array.isArray(foldedStacks)
    ? foldedStacks
    : foldedStacks.split("\n");
  const frameIndex = new Map<string, number>();
  const frames: Array<{ name: string }> = [];
  const samples: number[][] = [];
  const weights: number[] = [];

  function indexOf(frame: string): number {
    const existing = frameIndex.get(frame);
    if (existing !== undefined) {
      return existing;
    }
    const index = frames.length;
    frames.push({ name: frame });
    frameIndex.set(frame, index);
    return index;
  }

  // Native trim plus split stay: a JS-level char scan measured slower
  // than the engine builtins on this path, so no manual rewrite.
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const separator = line.lastIndexOf(" ");
    if (separator === -1) {
      continue;
    }
    const stack = line.slice(0, separator);
    const count = Number.parseInt(line.slice(separator + 1), 10);
    if (stack === "" || Number.isNaN(count) || count <= 0) {
      continue;
    }
    samples.push(stack.split(";").map(indexOf));
    weights.push(count);
  }

  if (samples.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Cannot convert empty folded stacks to speedscope",
      ["Collect a CPU profile first."],
    );
  }

  return {
    $schema: "https://www.speedscope.app/file-format-schema.json",
    profiles: [
      {
        type: "sampled",
        name: options.name ?? "cpu",
        unit: "none",
        startValue: 0,
        endValue: weights.reduce((sum, value) => sum + value, 0),
        samples,
        weights,
        frames: frames.map((frame) => ({ name: frame.name })),
      },
    ],
    shared: { frames: frames.map((frame) => ({ name: frame.name })) },
    activeProfileIndex: 0,
  };
}

/** Convert folded stacks and save a .speedscope.json file */
export async function saveSpeedscope(
  foldedStacks: string[] | string,
  options: SpeedscopeOptions = {},
): Promise<{ file: string; bytes: number }> {
  const document = foldedToSpeedscope(foldedStacks, { name: options.name });
  const file =
    options.outFile ?? path.join(process.cwd(), "profile.speedscope.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(document), "utf8");
  const stat = await fs.stat(file);
  return { file, bytes: stat.size };
}

/**
 * Render folded stacks to an SVG flame graph.
 * Tries inferno first, then flamegraph.pl; throws ToolNotFound when
 * neither renderer is installed.
 */
export async function renderFlamegraphSvg(
  folded: string[] | string | { foldedFile: string },
  options: RenderFlameOptions = {},
): Promise<{ file: string; bytes: number; tool: string }> {
  const toolPaths = options.toolPaths;
  const inferno = findExecutable(
    "inferno",
    toolPaths === undefined ? {} : { toolPaths },
  );
  const flamegraph = findExecutable(
    "flamegraph.pl",
    toolPaths === undefined ? {} : { toolPaths },
  );
  const renderer =
    inferno !== undefined
      ? "inferno"
      : flamegraph !== undefined
        ? "flamegraph.pl"
        : undefined;
  if (renderer === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "No flame-graph renderer found (tried 'inferno' and 'flamegraph.pl')",
      ["Install inferno (cargo install inferno) or the flamegraph.pl script."],
    );
  }
  const executable = (inferno ?? flamegraph) as string;
  let foldedFile: string;
  if (typeof folded === "object" && !Array.isArray(folded)) {
    foldedFile = folded.foldedFile;
  } else {
    const lines = Array.isArray(folded) ? folded : folded.split("\n");
    const content =
      lines
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .join("\n") + "\n";
    if (content.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "Cannot render an empty folded-stacks payload",
        ["Collect a CPU profile first."],
      );
    }
    foldedFile =
      options.outFile === undefined
        ? foldedFileFallback()
        : options.outFile + ".folded";
    await fs.writeFile(foldedFile, content, "utf8");
  }
  const outFile =
    options.outFile ?? foldedFile.replace(/\.folded$/, "") + ".svg";
  const args =
    renderer === "inferno"
      ? ["flamegraph", foldedFile, "--output", outFile]
      : [foldedFile, "--title", options.title ?? "CPU flame graph"];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: Error) => {
      reject(
        new PerfError(
          PerfErrorCode.SpawnFailed,
          "Failed to run " + renderer + ": " + error.message,
          ["Verify the renderer is installed and executable."],
          { cause: error },
        ),
      );
    });
    child.on("close", (code: number | null) => {
      if (code !== 0) {
        reject(
          new PerfError(
            PerfErrorCode.CommandFailed,
            renderer +
              " failed" +
              (stderr.trim() === "" ? "" : ": " + stderr.trim().slice(0, 300)),
            ["Verify the folded input uses stack;frames samples format."],
          ),
        );
        return;
      }
      resolve();
    });
    setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new PerfError(
          PerfErrorCode.CommandTimeout,
          renderer + " rendering timed out",
          ["Retry with a smaller folded input."],
        ),
      );
    }, options.timeout ?? 120000).unref();
  });
  const stat = await fs.stat(outFile);
  return { file: outFile, bytes: stat.size, tool: renderer };
}

function foldedFileFallback(): string {
  return path.join(process.cwd(), "profile-" + Date.now() + ".folded");
}

/**
 * Serve a raw pprof file with `go tool pprof -http` and return the URL.
 * The caller closes the returned handle to stop the server.
 */
export async function openPprofHttp(
  profileFile: string,
  options: PprofHttpOptions = {},
): Promise<{ url: string; close: () => Promise<void> }> {
  const go = findExecutable(
    "go",
    options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths },
  );
  if (go === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'go' was not found",
      ["Install the Go toolchain to serve pprof profiles."],
    );
  }
  try {
    await fs.access(profileFile);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "pprof file is not readable: " + profileFile,
      ["Check that the profile file exists."],
      { cause: error },
    );
  }
  const port = options.port ?? 18080;
  const child = spawn(
    go,
    ["tool", "pprof", "-http=127.0.0.1:" + port, profileFile],
    {
      stdio: "ignore",
      detached: true,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (child.exitCode !== null && child.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      "go tool pprof -http exited early",
      ["Verify the profile file is a valid pprof file."],
    );
  }
  return {
    url: "http://127.0.0.1:" + port,
    close: async (): Promise<void> => {
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, "SIGTERM");
        }
      } catch {
        child.kill("SIGTERM");
      }
    },
  };
}

/** Open a report or SVG file with the platform viewer (no shell) */
export async function openPath(file: string): Promise<void> {
  const opener =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "explorer"
        : "xdg-open";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(opener, [file], { stdio: "ignore" });
    child.on("error", (error: Error) => {
      reject(
        new PerfError(
          PerfErrorCode.SpawnFailed,
          "Failed to open " + file + ": " + error.message,
          ["Open the file manually."],
          { cause: error },
        ),
      );
    });
    child.on("close", () => resolve());
    setTimeout(() => resolve(), 5000).unref();
  });
}
