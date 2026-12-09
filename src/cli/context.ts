/**
 * CLI runtime context
 *
 * Owns the mutable state shared by command groups and exposes the session
 * helpers commands need. Commands receive the context instead of reaching
 * for module-level globals.
 */

import fs from "node:fs";
import { SessionManager } from "../session/manager.js";
import type { AutoContext, OutputMode } from "../session/manager.js";
import { DaemonClient, DaemonCommands } from "../daemon/index.js";
import { resolveProjectSocketPath, resolveSocketPath } from "../ipc/index.js";
import { readSourceContext } from "../sdk/query/index.js";
import type { SourceMap } from "../types/config.js";
import { sourceMapFromConfig } from "../types/config.js";
import { writeContext, writeError, writeSummary } from "./formatter.js";
import type { ContextField } from "./formatter.js";

export class CliContext {
  readonly sessionManager = new SessionManager();
  outputMode: OutputMode = "text";
  contextLines = 5;
  quiet = false;
  fields: ContextField[] | undefined;
  stackLimit: number | undefined;
  localsLimit: number | undefined;
  threadsLimit: number | undefined;
  sourceLimit: number | undefined;
  outputLimit: number | undefined;
  maxValueLength: number | undefined;
  maxArrayPreview: number | undefined;
  filterPattern: string | undefined;
  tableLimit: number | undefined;
  tablePattern: string | undefined;
  daemonMode = false;
  daemonClient: DaemonClient | null = null;
  daemonSocketPath = resolveSocketPath();
  sourceMaps: string[] = [];

  resolveDaemonSocket(options: { socket?: string; project?: string }): string {
    if (options.socket) return resolveSocketPath(options.socket);
    if (options.project) return resolveProjectSocketPath(options.project);
    return resolveSocketPath(this.daemonSocketPath);
  }

  /**
   * Get the current client or exit with error.
   */
  requireClient(): NonNullable<ReturnType<SessionManager["getCurrentClient"]>> {
    const client = this.sessionManager.getCurrentClient();
    if (!client) {
      writeError(
        "No active debug session. Use `dap debug <protocol>` first.",
        this.outputMode,
      );
      process.exit(1);
    }
    return client;
  }

  /**
   * Load session state (active thread / frame). Daemon mode reads the
   * daemon-side persistent state so it survives across CLI processes.
   */
  async loadSessionState(): Promise<{
    activeThreadId?: string;
    activeFrameIndex: number;
  }> {
    const { daemonMode, daemonClient, sessionManager } = this;
    if (daemonMode && daemonClient) {
      try {
        return (await daemonClient.request(
          DaemonCommands.state,
          {},
          sessionManager.getCurrentSessionId(),
        )) as {
          activeThreadId?: string;
          activeFrameIndex: number;
        };
      } catch {
        // No session yet — fall through to local defaults
      }
    }
    return {
      activeThreadId: sessionManager.getActiveThread(),
      activeFrameIndex: sessionManager.getActiveFrameIndex(),
    };
  }

  /**
   * Persist session state locally and, in daemon mode, on the daemon side.
   */
  async saveSessionState(patch: {
    activeThreadId?: string;
    activeFrameIndex?: number;
  }): Promise<void> {
    const { daemonMode, daemonClient, sessionManager } = this;
    if (patch.activeThreadId !== undefined) {
      sessionManager.setActiveThread(patch.activeThreadId);
    }
    if (patch.activeFrameIndex !== undefined) {
      sessionManager.setActiveFrameIndex(patch.activeFrameIndex);
    }
    if (daemonMode && daemonClient) {
      try {
        await daemonClient.request(
          DaemonCommands.state,
          patch,
          sessionManager.getCurrentSessionId(),
        );
      } catch {
        // State persistence is best-effort
      }
    }
  }

  /**
   * Get the active thread ID or the first available one.
   */
  async resolveThreadId(threadId?: string): Promise<string> {
    if (threadId) {
      await this.saveSessionState({ activeThreadId: threadId });
      return threadId;
    }

    const state = await this.loadSessionState();
    if (state.activeThreadId) return state.activeThreadId;

    const client = this.requireClient();
    const threads = await client.threads();
    const first = threads[0];
    if (first) {
      await this.saveSessionState({ activeThreadId: first.id });
      return first.id;
    }

    writeError("No threads available", this.outputMode);
    process.exit(1);
  }

  async buildAutoContext(
    threadId?: string,
    options?: {
      includeSource?: boolean;
      includeLocals?: boolean;
      includeStack?: boolean;
    },
  ): Promise<AutoContext> {
    const client = this.requireClient();
    const ctx: AutoContext = {};

    const state = await this.loadSessionState();
    const tid = threadId ?? state.activeThreadId;
    const opts = {
      includeSource: true,
      includeLocals: true,
      includeStack: true,
      ...options,
    };

    try {
      const threads = await client.threads();
      ctx.threads = threads;

      if (tid) {
        const currentThread = threads.find((t) => t.id === tid);
        if (currentThread) {
          ctx.thread = currentThread;
        }

        if (opts.includeStack) {
          const frames = await client.stack(tid);
          ctx.stack = frames;

          const topFrame = frames[state.activeFrameIndex] ?? frames[0];
          if (topFrame) {
            ctx.location = {
              file: topFrame.location,
              line: topFrame.line,
              method: topFrame.method,
            };

            if (opts.includeSource && topFrame.location !== "<unknown>") {
              const session = this.sessionManager.getCurrentSession();
              const mapped = session ? sourceMapFromConfig(session.config as Record<string, unknown>) : undefined;
              const fallback: SourceMap | undefined = mapped ?? this.currentSourceMap();
              ctx.sourceContext = await readSourceContext(
                topFrame.location,
                topFrame.line,
                this.contextLines,
                fallback,
              );
            }

            if (opts.includeLocals) {
              ctx.locals = await client.locals(tid, state.activeFrameIndex);
            }
          }
        }
      }
    } catch {
      // Partial context is fine
    }

    return ctx;
  }

  /** Merge repeated remote=local flags into a mapping table */
  currentSourceMap(): SourceMap | undefined {
    if (this.sourceMaps.length === 0) {
      return undefined;
    }
    const mapped: SourceMap = {};
    for (const raw of this.sourceMaps) {
      const eq = raw.indexOf("=");
      if (eq <= 0 || eq === raw.length - 1) {
        continue;
      }
      const remote = raw.slice(0, eq).trim();
      const local = raw.slice(eq + 1).trim();
      if (remote.length > 0 && local.length > 0) {
        mapped[remote] = local;
      }
    }
    return Object.keys(mapped).length > 0 ? mapped : undefined;
  }

  /**
   * After a mutation command, output auto-context.
   */
  /** Current context view derived from CLI flags */
  viewOptions(): {
    fields?: ContextField[];
    stackLimit?: number;
    localsLimit?: number;
    threadsLimit?: number;
    sourceLimit?: number;
    outputLimit?: number;
    maxValueLength?: number;
    maxArrayPreview?: number;
    pattern?: string;
  } {
    return {
      fields: this.fields,
      stackLimit: this.stackLimit,
      localsLimit: this.localsLimit,
      threadsLimit: this.threadsLimit,
      sourceLimit: this.sourceLimit,
      outputLimit: this.outputLimit,
      maxValueLength: this.maxValueLength,
      maxArrayPreview: this.maxArrayPreview,
      pattern: this.filterPattern,
    };
  }

  async emitAutoContext(threadId?: string): Promise<void> {
    const ctx = await this.buildAutoContext(threadId);
    if (this.quiet) {
      writeSummary(ctx, this.outputMode);
      return;
    }
    writeContext(ctx, this.outputMode, this.viewOptions());
  }
}

export const context = new CliContext();

/** Wait until a path disappears or the timeout elapses. */
export async function waitForFileRemoval(
  filePath: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Normalize buffered output payloads into printable lines. */
export function formatOutputData(data: unknown): string[] {
  if (typeof data === "string") return [data];
  if (Array.isArray(data)) return data.map((item) => String(item));
  if (typeof data === "object" && data !== null) {
    const nested = (data as { data?: unknown }).data;
    if (typeof nested === "string") return [nested];
    if (Array.isArray(nested)) return nested.map((item) => String(item));
  }
  return [String(data)];
}
