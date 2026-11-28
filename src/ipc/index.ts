/**
 * IPC Transport module
 */

export {
  frameEncode,
  frameDecoder,
  resolveSocketPath,
  createIpcServer,
  createIpcConnection,
} from "./transport.js";
export type { IpcConnection, IpcServerHandle } from "./transport.js";
