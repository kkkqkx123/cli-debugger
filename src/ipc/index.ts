/**
 * IPC Transport module
 */

export {
  frameEncode,
  frameDecoder,
  exceedsFrameLimit,
  MAX_FRAME_SIZE,
  resolveSocketPath,
  resolveProjectSocketPath,
  resolveTokenPath,
  createIpcServer,
  createIpcConnection,
} from "./transport.js";
export type { IpcConnection, IpcServerHandle } from "./transport.js";
