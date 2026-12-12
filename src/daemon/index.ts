/**
 * Daemon module
 *
 * Persistent debug session hosting: DaemonServer owns sessions and buffers
 * events; DaemonClient/DaemonProtocolClient provide transparent remote access
 * for the CLI and SDK.
 */

export { EventBuffer, STOP_EVENT_TYPES } from "./eventBuffer.js";
export type { BufferedEvent } from "./eventBuffer.js";

export { DaemonCommands, INVOKE_WHITELIST, serializeValue, deserializeValue } from "./protocol.js";
export type { IpcRequest, IpcResponse } from "./protocol.js";

export { DaemonServer } from "./server.js";
export type { DaemonServerOptions } from "./server.js";

export { DaemonClient, DaemonError } from "./client.js";
export type { AwaitStopOptions } from "./client.js";

export { spawnDaemon, resolveDaemonLogPath } from "./autostart.js";
export type { DaemonStartResult, SpawnDaemonOptions } from "./autostart.js";

export {
  NOOP_TARGET,
  capabilitiesFor,
  createSessionBackend,
} from "./backend.js";
export type {
  EventSource,
  SessionBackend,
  SessionCapabilities,
  TargetController,
  TargetOutputLine,
} from "./backend.js";

export {
  LaunchError,
  ManagedTarget,
  buildLaunchSpec,
  launchTarget,
  managedTargetFromSpec,
  tokenizeCommand,
  waitForPort,
} from "./launch.js";
export type { LaunchSpec } from "./launch.js";

export { DaemonProtocolClient, remoteClientFactory } from "./remoteProtocol.js";
export type { RemoteSessionMeta } from "./remoteProtocol.js";
