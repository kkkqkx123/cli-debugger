/**
 * Managed target process wrapper
 *
 * Owns a spawned target/adapter child process, buffers its output and
 * implements TargetController for the daemon.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import type { LaunchSpec } from "./launch-types.js";
import { buildWatchdogSpec } from "./launch-spec.js";
import { delay } from "./launch-util.js";
import type { TargetController, TargetOutputLine } from "./backend.js";

/** Maximum buffered target output lines before the oldest are evicted */
const MAX_TARGET_OUTPUT_LINES = 2000;

/** Daemon-owned child process implementing TargetController */
export class ManagedTarget implements TargetController {
  readonly managed = true;
  /**
   * Process-group leader pid. On POSIX with the watchdog shim this is the
   * shim pid (the group id used for group signaling); without the shim it
   * is the target process itself. Use {@link targetPid} for the real
   * target process pid.
   */
  readonly pid: number | undefined;
  private child: ChildProcess;
  private readonly processGroup: boolean;
  private readonly wrapped: boolean;
  private targetPidValue: number | undefined;
  private stopping = false;
  private stderrLines: string[] = [];
  private outputLines: TargetOutputLine[] = [];
  private lineTails: { stdout: string; stderr: string } = { stdout: "", stderr: "" };
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private spawnError: Error | null = null;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(spec: LaunchSpec) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    // POSIX targets run under the watchdog shim, which owns the process
    // group. Spawning it detached makes the group id equal to the shim pid,
    // so stop() can signal the whole group (target plus its children).
    const shimSpec = buildWatchdogSpec(spec);
    this.wrapped = shimSpec !== null;
    const effectiveSpec = shimSpec ?? spec;
    this.processGroup = process.platform !== "win32";
    // When wrapped, the fourth pipe carries the shim's target-pid report.
    this.child = spawn(effectiveSpec.command, effectiveSpec.args, {
      cwd: effectiveSpec.cwd,
      env: { ...process.env, ...effectiveSpec.env },
      stdio: this.wrapped
        ? ["ignore", "pipe", "pipe", "pipe"]
        : ["ignore", "pipe", "pipe"],
      detached: this.processGroup,
    });
    this.pid = this.child.pid;
    if (!this.wrapped) this.targetPidValue = this.child.pid;
    this.listenTargetPidReport();
    this.child.stderr?.on("data", (chunk: Buffer | string) => {
      this.appendStderr(String(chunk));
      this.appendOutput(String(chunk), "stderr");
    });
    this.child.stdout?.on("data", (chunk: Buffer | string) => {
      this.appendOutput(String(chunk), "stdout");
    });
    this.child.once("error", (err) => {
      this.spawnError = err;
      this.finishExit(null, null);
    });
    this.child.once("exit", (code, signal) => {
      this.finishExit(code, signal);
      // The shim exiting outside of stop() means it was killed on its own
      // (SIGKILL, OOM killer, ...). The group id equals the shim pid and
      // outlives it, so the orphaned target is still reachable and gets
      // reaped here. On the normal forwarding path the target already
      // exited and the kill is a harmless ESRCH.
      if (!this.stopping) this.reapOrphanedGroup();
    });
  }

  /**
   * Pid of the real target process. Equal to {@link pid} when the watchdog
   * shim is not used; when wrapped, the shim reports the target pid over
   * the extra pipe and this stays undefined until the report arrives.
   */
  get targetPid(): number | undefined {
    return this.targetPidValue;
  }

  /** Whether the child has exited or failed to spawn */
  get exited(): boolean {
    return this.exitInfo !== null;
  }

  /** Resolves when the child process exits or fails to spawn */
  get exit(): Promise<void> {
    return this.exitPromise;
  }

  /** Last captured stderr lines, for diagnostics */
  get stderrTail(): string {
    return this.stderrLines.slice(-50).join("\n");
  }

  /**
   * Drain captured target process output (stdout and stderr) line by line.
   * The daemon calls this from its poll loop and forwards the lines into
   * the session event buffer as `output` events.
   */
  drainOutput(): TargetOutputLine[] {
    const drained = this.outputLines;
    this.outputLines = [];
    return drained;
  }

  /** Error reported by spawn, if any */
  get error(): Error | null {
    return this.spawnError;
  }

  /**
   * Read the shim's target-pid report from the extra stdio pipe (fd 3 of
   * the shim). One JSON object per line; malformed or unknown lines are
   * ignored. Reporting is best-effort.
   */
  private listenTargetPidReport(): void {
    const report = this.child.stdio?.[3];
    if (!(report instanceof Readable)) return;
    let buffer = "";
    report.setEncoding("utf8");
    report.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const parsed = JSON.parse(line) as { targetPid?: unknown };
          if (typeof parsed.targetPid === "number") {
            this.targetPidValue = parsed.targetPid;
          }
        } catch {
          // Malformed report; ignore
        }
      }
    });
    report.on("error", () => {
      // Reporting is best-effort; diagnostics only
    });
  }

  /**
   * Kill the whole process group when the watchdog shim died on its own.
   * The group id equals the shim pid and outlives it, so any orphaned
   * target process (and its helpers) is still reachable and gets reaped.
   * When the group is already empty the kill fails with ESRCH harmlessly.
   */
  private reapOrphanedGroup(): void {
    if (!this.wrapped || !this.processGroup || !this.pid) return;
    try {
      process.kill(-this.pid, "SIGKILL");
      this.appendStderr(
        "[cli-debugger] watchdog shim exited unexpectedly; reaped the orphaned target process group",
      );
    } catch {
      // Group already gone; nothing to reap
    }
  }

  /** Whether any process still belongs to the shim's process group */
  private groupAlive(): boolean {
    if (!this.wrapped || !this.processGroup || !this.pid) return !this.exited;
    try {
      process.kill(-this.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Poll until the process group drains or the timeout expires. Waiting on
   * the group (instead of only the shim exit event) keeps stop() correct
   * even when the shim is killed on its own, and gives graceful targets
   * their full window before the SIGKILL escalation.
   */
  private async awaitGroupDrain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!this.groupAlive()) return true;
      if (Date.now() >= deadline) return false;
      await delay(50);
    }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (this.processGroup && this.pid) {
      try {
        process.kill(-this.pid, signal);
        return;
      } catch {
        // Fall back to a single-process signal below
      }
    }
    this.child.kill(signal);
  }

  /**
   * Stop the target process tree with a graceful signal, then force kill.
   * On POSIX the whole process group is signaled so targets that spawn
   * helpers cannot survive as orphans. Completion is detected via the
   * process group draining, which stays correct even when the watchdog
   * shim is killed separately mid-stop.
   */
  async stop(): Promise<void> {
    if (this.exited) return;
    this.stopping = true;
    this.signalGroup("SIGTERM");
    if (await this.awaitGroupDrain(2000)) return;
    this.signalGroup("SIGKILL");
    if (await this.awaitGroupDrain(500)) return;
    this.signalGroup("SIGKILL");
  }

  private appendStderr(text: string): void {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length > 0) this.stderrLines.push(line);
    }
    if (this.stderrLines.length > 200) {
      this.stderrLines.splice(0, this.stderrLines.length - 200);
    }
  }

  /**
   * Buffer a raw output chunk by splitting it into complete lines. Trailing
   * partial lines stay in the per-stream tail until the next chunk arrives.
   */
  private appendOutput(chunk: string, stream: "stdout" | "stderr"): void {
    const combined = this.lineTails[stream] + chunk;
    const lines = combined.split(/\r?\n/);
    this.lineTails[stream] = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) this.outputLines.push({ text: line, stream });
    }
    if (this.outputLines.length > MAX_TARGET_OUTPUT_LINES) {
      this.outputLines.splice(0, this.outputLines.length - MAX_TARGET_OUTPUT_LINES);
    }
  }

  private finishExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal };
    this.resolveExit();
  }
}

/**
 * Create a managed target from a launch spec.
 * @param spec - Launch specification
 */
export function managedTargetFromSpec(spec: LaunchSpec): ManagedTarget {
  return new ManagedTarget(spec);
}
