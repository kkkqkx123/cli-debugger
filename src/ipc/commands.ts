/**
 * IPC command extension registry
 *
 * Core daemon commands live in the server switch. Domains that are hosted by
 * the daemon (currently perf) register additional command handlers here at
 * module load, so the daemon transport does not depend on them.
 */

/** Error carrying a stable IPC error code */
export class IpcCommandError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "IpcCommandError";
  }

  /** Convert to JSON-serializable object */
  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message };
  }
}

/** Session access exposed to an external command handler */
export interface IpcCommandSession {
  id: string;
  client: unknown;
}

/** Per-request context passed to external command handlers */
export interface IpcCommandContext {
  /** Session explicitly addressed by the request, if any */
  sessionId?: string;
  /** Per-server state bag for domains that need request-scoped storage */
  state: Map<string, unknown>;
  /** Resolve the addressed session or throw IpcCommandError */
  requireSession(): IpcCommandSession;
}

/** External command handler */
export type IpcCommandHandler = (
  context: IpcCommandContext,
  params: Record<string, unknown>,
) => Promise<unknown>;

const handlers = new Map<string, IpcCommandHandler>();

/** Register an external command handler by IPC command name */
export function registerIpcCommand(
  command: string,
  handler: IpcCommandHandler,
): void {
  if (handlers.has(command)) {
    throw new IpcCommandError(
      "already_registered",
      `IPC command '${command}' is already registered`,
    );
  }
  handlers.set(command, handler);
}

/** Look up an external command handler */
export function resolveIpcCommand(
  command: string,
): IpcCommandHandler | undefined {
  return handlers.get(command);
}

/** Lifecycle hooks contributed by an external command domain */
export interface IpcCommandExtension {
  /** Key under the daemon `status` response */
  name: string;
  /** Status payload for this domain */
  status(state: ReadonlyMap<string, unknown>): unknown;
  /** Whether the domain still has work that must keep the daemon alive */
  hasActiveWork(state: ReadonlyMap<string, unknown>): boolean;
  /** Abort and await all domain work before the daemon exits */
  shutdown(state: Map<string, unknown>): Promise<void>;
}

const extensions = new Set<IpcCommandExtension>();

/** Register lifecycle hooks for an external command domain */
export function registerIpcExtension(extension: IpcCommandExtension): void {
  extensions.add(extension);
}

/** Collect status payloads from all registered extensions */
export function collectIpcStatus(
  state: ReadonlyMap<string, unknown>,
): Record<string, unknown> {
  const status: Record<string, unknown> = {};
  for (const extension of extensions) {
    status[extension.name] = extension.status(state);
  }
  return status;
}

/** Whether any external domain still has active work */
export function hasActiveIpcWork(
  state: ReadonlyMap<string, unknown>,
): boolean {
  for (const extension of extensions) {
    if (extension.hasActiveWork(state)) {
      return true;
    }
  }
  return false;
}

/** Abort and await all external domain work */
export async function shutdownIpcExtensions(
  state: Map<string, unknown>,
): Promise<void> {
  await Promise.all(
    [...extensions].map(async (extension) => {
      await extension.shutdown(state);
    }),
  );
}
