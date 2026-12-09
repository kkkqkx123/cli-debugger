/**
 * Session Manager
 *
 * Manages debug protocol sessions, tracks active sessions,
 * and provides a unified interface for CLI commands.
 */

import { createClient } from "../protocol/client.js";
import { commandError, ErrorCodes } from "../protocol/errors.js";
import type { DebugProtocol } from "../protocol/base.js";
import type { ExtendedDebugProtocol } from "../protocol/extended.js";
import type { DebugConfig } from "../types/config.js";
import { isLoopbackHost } from "../types/config.js";
import type { ThreadInfo, StackFrame, BreakpointInfo, Variable } from "../types/debug.js";

/** Information about a debug session (for listing) */
export interface SessionInfo {
  id: string;
  protocol: string;
  target: string;
  status: "running" | "stopped";
  activeThreadId?: string;
  createdAt: Date;
  remote?: boolean;
}

/** Internal session state */
interface Session {
  client: DebugProtocol;
  config: DebugConfig;
  activeThreadId?: string;
  activeFrameIndex: number;
  createdAt: Date;
  /** Breakpoints disabled via simulated enable/disable (location cache) */
  disabledBreakpoints: Map<string, { location: string; condition?: string }>;
}

/** Auto-context result returned after each mutation command */
export interface AutoContext {
  thread?: ThreadInfo;
  location?: { file: string; line: number; method: string };
  sourceContext?: string[];
  locals?: Variable[];
  stack?: StackFrame[];
  output?: string[];
  threads?: ThreadInfo[];
  breakpoints?: BreakpointInfo[];
}

/** Output mode for the CLI */
export type OutputMode = "text" | "json";

/** In-process monotonic counter ensuring unique fallback session IDs */
let sessionCounter = 0;

/**
 * SessionManager
 *
 * Manages debug protocol instances, providing session lifecycle
 * management and a unified interface for CLI command handlers.
 */
export class SessionManager {
  private sessions = new Map<string, Session>();
  private currentSessionId: string | undefined;
  private clientFactory: ((config: DebugConfig) => Promise<DebugProtocol>) | undefined;

  /**
   * Inject a custom client factory used by createSession.
   * Used by daemon mode to substitute remote protocol clients.
   * @param factory - Async factory producing a connected DebugProtocol client
   */
  setClientFactory(factory: (config: DebugConfig) => Promise<DebugProtocol>): void {
    this.clientFactory = factory;
  }

  /**
   * Remove the injected client factory and restore registry-based creation.
   */
  clearClientFactory(): void {
    this.clientFactory = undefined;
  }

  /**
   * Create a new debug session
   * @param config - Debug configuration
   * @returns Session ID
   */
  async createSession(config: DebugConfig): Promise<string> {
    const client = this.clientFactory
      ? await this.clientFactory(config)
      : await createClient(config);
    return this.registerSession(client, config);
  }

  /**
   * Register an already-connected client as a session without opening a
   * new protocol connection. Used by daemon mode to attach to sessions
   * hosted by the daemon process.
   * @param client - Connected protocol client
   * @param config - Debug configuration backing the session
   * @param id - Explicit session ID (defaults to the client's daemonSessionId)
   * @returns Session ID
   */
  registerSession(
    client: DebugProtocol,
    config: DebugConfig,
    id?: string,
    state?: { activeThreadId?: string; activeFrameIndex?: number },
  ): string {
    const daemonSessionId = (client as { daemonSessionId?: string }).daemonSessionId;
    const sid = id ?? daemonSessionId ?? `session_${Date.now()}_${++sessionCounter}`;
    this.sessions.set(sid, {
      client,
      config,
      activeThreadId: state?.activeThreadId,
      activeFrameIndex: state?.activeFrameIndex ?? 0,
      createdAt: new Date(),
      disabledBreakpoints: new Map(),
    });
    this.currentSessionId = sid;
    return sid;
  }

  /**
   * Close a debug session
   * @param id - Session ID (defaults to current session)
   */
  async closeSession(id?: string): Promise<void> {
    const sessionId = id ?? this.currentSessionId;
    if (!sessionId) return;

    const session = this.sessions.get(sessionId);
    if (session) {
      try {
        await session.client.close();
      } catch {
        // Ignore close errors
      }
      this.sessions.delete(sessionId);
      if (this.currentSessionId === sessionId) {
        this.currentSessionId = this.sessions.keys().next().value ?? undefined;
      }
    }
  }

  /**
   * Drop local bookkeeping for a session without closing its client.
   * Used after a SessionBackend has already closed the client and target.
   * @param id - Session ID
   * @returns true if the session existed
   */
  removeSession(id: string): boolean {
    const existed = this.sessions.delete(id);
    if (this.currentSessionId === id) {
      this.currentSessionId = this.sessions.keys().next().value ?? undefined;
    }
    return existed;
  }

  /**
   * Close all sessions
   */
  async closeAllSessions(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }

  /**
   * Drop all local session bookkeeping without closing the remote sessions.
   * Used when a daemon-backed Debugger disconnects but keeps sessions alive.
   */
  clearSessions(): void {
    this.sessions.clear();
    this.currentSessionId = undefined;
  }

  /**
   * Get a session by ID
   * @param id - Session ID (defaults to current session)
   */
  getSession(id?: string): Session | undefined {
    return this.sessions.get(id ?? this.currentSessionId ?? "");
  }

  /**
   * Get the current session
   */
  getCurrentSession(): Session | undefined {
    return this.currentSessionId
      ? this.sessions.get(this.currentSessionId)
      : undefined;
  }

  /**
   * Get the debug protocol client for a session
   * @param id - Session ID (defaults to current session)
   */
  getClient(id?: string): DebugProtocol | undefined {
    return this.getSession(id)?.client;
  }

  /**
   * Get the current protocol client
   */
  getCurrentClient(): DebugProtocol | undefined {
    return this.getCurrentSession()?.client;
  }

  /**
   * Check if the extended protocol interface is available
   */
  getExtendedClient(id?: string): ExtendedDebugProtocol | undefined {
    return this.getClient(id) as ExtendedDebugProtocol | undefined;
  }

  /**
   * List all sessions
   */
  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.entries()).map(([id, s]) => ({
      id,
      protocol: s.config.protocol,
      target: `${s.config.host}:${s.config.port}`,
      status: s.client.isConnected() ? "running" : "stopped",
      activeThreadId: s.activeThreadId,
      createdAt: s.createdAt,
      remote: !isLoopbackHost(String(s.config.host ?? "")),
    }));
  }

  /**
   * Set the current active session
   * @param id - Session ID
   * @returns true if the session exists
   */
  setCurrentSession(id: string): boolean {
    if (this.sessions.has(id)) {
      this.currentSessionId = id;
      return true;
    }
    return false;
  }

  /**
   * Get the current session ID
   */
  getCurrentSessionId(): string | undefined {
    return this.currentSessionId;
  }

  /**
   * Set the active thread for the current session
   * @param threadId - Thread ID
   */
  setActiveThread(threadId: string): void {
    const session = this.getCurrentSession();
    if (session) {
      session.activeThreadId = threadId;
    }
  }

  /**
   * Get the active thread ID for the current session
   */
  getActiveThread(): string | undefined {
    return this.getCurrentSession()?.activeThreadId;
  }

  /**
   * Set the active frame index for the current session
   * @param frameIndex - Frame index
   */
  setActiveFrameIndex(frameIndex: number): void {
    const session = this.getCurrentSession();
    if (session) {
      session.activeFrameIndex = frameIndex;
    }
  }

  /**
   * Get the active frame index for the current session
   */
  getActiveFrameIndex(): number {
    return this.getCurrentSession()?.activeFrameIndex ?? 0;
  }

  /**
   * Get the number of active sessions
   */
  getSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Check if there is an active session
   */
  hasActiveSession(): boolean {
    return this.currentSessionId !== undefined && this.sessions.has(this.currentSessionId);
  }

  /**
   * Get current session info
   */
  getCurrentSessionInfo(): SessionInfo | undefined {
    return this.listSessions().find((s) => s.id === this.currentSessionId);
  }

  /**
   * Get all active sessions with their clients (for event polling)
   */
  getActiveSessions(): Array<{ id: string; client: DebugProtocol }> {
    return Array.from(this.sessions.entries()).map(([id, s]) => ({ id, client: s.client }));
  }

  /**
   * Disable a breakpoint for a session.
   * Prefers the extended protocol's disableBreakpoint; otherwise simulates
   * by removing the breakpoint and caching its location for re-enabling.
   * @param id - Breakpoint ID
   * @param sessionId - Session ID (defaults to current session)
   */
  async disableBreakpoint(id: string, sessionId?: string): Promise<void> {
    const session = this.sessions.get(sessionId ?? this.currentSessionId ?? "");
    if (!session) {
      throw commandError(ErrorCodes.ResourceNotFound, `Session not found: ${sessionId ?? this.currentSessionId}`);
    }

    const ext = session.client as ExtendedDebugProtocol;
    if (typeof ext.disableBreakpoint === "function") {
      await ext.disableBreakpoint(id);
      return;
    }

    const bps = await session.client.breakpoints();
    const bp = bps.find((b) => b.id === id);
    if (!bp) {
      throw commandError(ErrorCodes.ResourceNotFound, `Breakpoint '${id}' not found`);
    }
    await session.client.removeBreakpoint(id);
    session.disabledBreakpoints.set(id, { location: bp.location, condition: bp.condition });
  }

  /**
   * Enable a previously disabled breakpoint for a session.
   * Prefers the extended protocol's enableBreakpoint; otherwise re-sets
   * the breakpoint from the cached location.
   * @param id - Breakpoint ID
   * @param sessionId - Session ID (defaults to current session)
   */
  async enableBreakpoint(id: string, sessionId?: string): Promise<void> {
    const session = this.sessions.get(sessionId ?? this.currentSessionId ?? "");
    if (!session) {
      throw commandError(ErrorCodes.ResourceNotFound, `Session not found: ${sessionId ?? this.currentSessionId}`);
    }

    const ext = session.client as ExtendedDebugProtocol;
    if (typeof ext.enableBreakpoint === "function") {
      await ext.enableBreakpoint(id);
      return;
    }

    const disabled = session.disabledBreakpoints.get(id);
    if (!disabled) {
      throw commandError(ErrorCodes.InvalidInput, `Breakpoint '${id}' is not disabled or was not recorded`);
    }
    await session.client.setBreakpoint(disabled.location, disabled.condition);
    session.disabledBreakpoints.delete(id);
  }
}