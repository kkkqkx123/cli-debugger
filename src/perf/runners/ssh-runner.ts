/**
 * SSH transport — remote tool execution without a daemon
 *
 * Runs profiling tools on a remote host through the system `ssh` binary.
 * Local spawning never uses a shell; remote arguments are shell-quoted so
 * script-style tools (bpftrace -e) survive the remote shell intact.
 */

import { spawn } from "node:child_process";
import process from "node:process";
import { PerfError, PerfErrorCode } from "../errors.js";
import type {
  AsyncCommandHandle,
  CommandRunOptions,
  ExternalCommandRunner,
} from "./runner.js";
import type { CommandResult } from "../types/index.js";

/** SSH connection options */
export interface SshOptions {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  connectTimeoutMs?: number;
  strictHostKeyChecking?: boolean;
  extraArgs?: string[];
}

/** Parse an ssh://user@host[:port] endpoint into SshOptions */
export function parseSshEndpoint(endpoint: string): SshOptions {
  const match = /^ssh:\/\/(?:([^@/:]+)@)?([^/:]+)(?::(\d+))?\/?$/.exec(endpoint.trim());
  if (match === null || match[2] === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid SSH endpoint: '${endpoint}'`,
      ["Use ssh://user@host[:port]."],
    );
  }
  const port = match[3] === undefined ? undefined : Number.parseInt(match[3], 10);
  if (port !== undefined && (!Number.isInteger(port) || port <= 0)) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid SSH port in endpoint: '${endpoint}'`,
      ["Use ssh://user@host[:port] with a positive integer port."],
    );
  }
  return {
    host: match[2],
    ...(match[1] === undefined ? {} : { user: match[1] }),
    ...(port === undefined ? {} : { port }),
  };
}

/** Shell-quote one remote argument for sh -c compatibility */
export function quoteShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=,@%+[\]()-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Build the local argv for `ssh [opts] destination -- remoteCmd` */
export function buildSshCommand(
  ssh: SshOptions,
  executable: string,
  args: string[],
): string[] {
  if (ssh.host.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "SSH host cannot be empty",
      ["Provide a non-empty SSH host."],
    );
  }
  if (executable.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Remote executable cannot be empty",
      ["Provide a remote tool name such as jstat."],
    );
  }
  const destination =
    ssh.user === undefined ? ssh.host : `${ssh.user}@${ssh.host}`;
  const remote = [executable, ...args].map(quoteShellArg).join(" ");
  return [
    ...(ssh.port === undefined ? [] : ["-p", String(ssh.port)]),
    ...(ssh.identityFile === undefined ? [] : ["-i", ssh.identityFile]),
    "-o",
    "BatchMode=yes",
    "-o",
    `StrictHostKeyChecking=${ssh.strictHostKeyChecking === false ? "no" : "yes"}`,
    "-o",
    `ConnectTimeout=${Math.max(1, Math.round((ssh.connectTimeoutMs ?? 10000) / 1000))}`,
    ...(ssh.extraArgs ?? []),
    "--",
    destination,
    remote,
  ];
}

/** Probe whether passwordless SSH to a host works */
export async function probeSshHost(
  ssh: SshOptions,
  timeoutMs = 10000,
): Promise<{ reachable: boolean; reason?: string }> {
  return new Promise<{ reachable: boolean; reason?: string }>((resolve) => {
    const child = spawn("ssh", buildSshCommand(ssh, "true", []), {
      stdio: "ignore",
      timeout: timeoutMs,
      windowsHide: true,
    });
    child.on("error", (error: Error) => {
      resolve({ reachable: false, reason: error.message });
    });
    child.on("close", (code: number | null) => {
      if (code === 0) {
        resolve({ reachable: true });
      } else {
        resolve({
          reachable: false,
          reason: `ssh exited with code ${code ?? "unknown"}`,
        });
      }
    });
    setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ reachable: false, reason: "ssh probe timed out" });
    }, timeoutMs).unref();
  });
}

/** Command runner that executes tools on a remote host via SSH */
export class SshCommandRunner implements ExternalCommandRunner {
  private readonly ssh: SshOptions;

  constructor(ssh: SshOptions) {
    if (ssh.host.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "SSH host cannot be empty",
        ["Provide a non-empty SSH host."],
      );
    }
    this.ssh = ssh;
  }

  async run(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<CommandResult> {
    const handle = await this.runAsync(executable, args, options);
    return handle.wait();
  }

  async runAsync(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<AsyncCommandHandle> {
    const argv = buildSshCommand(this.ssh, executable, args);
    const timeout = options.timeout ?? 30000;
    const maxBytes = options.maxOutputBytes ?? 16 * 1024 * 1024;
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;

    const child = spawn("ssh", argv, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...options.env },
    });

    const result = new Promise<CommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        reject(
          new PerfError(
            PerfErrorCode.CommandTimeout,
            `SSH command '${executable}' timed out after ${timeout}ms`,
            ["Increase the perf timeout configuration."],
          ),
        );
      }, timeout);
      timer.unref();

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes + chunk.byteLength > maxBytes) {
          truncated = true;
          child.kill("SIGTERM");
          return;
        }
        stdoutBytes += chunk.byteLength;
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes + chunk.byteLength > maxBytes) {
          truncated = true;
          child.kill("SIGTERM");
          return;
        }
        stderrBytes += chunk.byteLength;
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(
          new PerfError(
            PerfErrorCode.SpawnFailed,
            `Failed to spawn ssh: ${error.message}`,
            ["Verify the ssh client is installed and the host is reachable."],
            { cause: error },
          ),
        );
      });
      child.on("close", (code: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new PerfError(
              PerfErrorCode.CommandFailed,
              `Remote '${executable}' failed (ssh exit ${code ?? "unknown"})${stderr.trim() === "" ? "" : `: ${stderr.trim().split("\n").slice(0, 3).join(" ")}`}`,
              [
                "Verify passwordless SSH and the remote tool installation.",
                "Check remote permissions (ptrace, perf_event) on the target host.",
              ],
            ),
          );
          return;
        }
        resolve({
          exitCode: code ?? 0,
          stdout,
          stderr,
          durationMs: Date.now() - startedAt,
          ...(truncated ? { truncated: true as const } : {}),
        });
      });
    });

    return {
      cancel: async (): Promise<void> => {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        if (!settled) {
          child.kill("SIGKILL");
        }
      },
      wait: () => result,
    };
  }

  async readFile(remotePath: string): Promise<Buffer> {
    const result = await this.run("base64", [remotePath], { timeout: 30000 });
    return Buffer.from(result.stdout.replace(/\s+/g, ""), "base64");
  }

  async removeFile(remotePath: string): Promise<void> {
    await this.run("rm", ["-f", remotePath], { timeout: 10000 });
  }
}
