/**
 * Shared DAP client helpers: transport request guard, location/value parsing
 * and thread-id mapping. Kept separate so the client facade stays small.
 */

import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { BaseDAPClient } from "./client.js";

/** Send a DAP request through the transport, rejecting when disconnected. */
export async function sendDAPRequest(
  client: BaseDAPClient,
  command: string,
  args?: unknown,
) {
  if (!client.transport || !client.connected) {
    throw new APIError(
      ErrorType.ConnectionError,
      ErrorCodes.ConnectionClosed,
      "Not connected to DAP adapter",
    );
  }
  return client.transport.sendRequest(command, args);
}

/**
 * Parse a "file:line" breakpoint location into source path and line.
 * Windows drive-letter paths ("C:\app.py:10") keep their leading colon.
 */
export function parseFileLocation(location: string): { sourcePath: string; line: number } {
  const start = /^[A-Za-z]:/.test(location) ? 2 : 0;
  const colonIndex = location.lastIndexOf(":");
  if (colonIndex < start) {
    return { sourcePath: location, line: 1 };
  }
  const sourcePath = location.substring(0, colonIndex);
  const line = parseInt(location.substring(colonIndex + 1), 10);
  return isNaN(line) ? { sourcePath, line: 1 } : { sourcePath, line };
}

/** Parse a DAP string value into a common primitive where possible. */
export function parseVariableValue(
  value: string,
  type: string,
  _variablesReference: number,
): unknown {
  if (value === "null" || value === "undefined") {
    return value;
  }
  if (type === "number") {
    const num = Number(value);
    return isNaN(num) ? value : num;
  }
  if (type === "boolean") {
    return value === "true";
  }
  return value;
}

/** Map a DAP numeric thread id to the local string id (identity mapping). */
export function toLocalThreadId(dapThreadId: number): string {
  return String(dapThreadId);
}

/** Map a local thread id back to the DAP numeric id; reject unparseable ids. */
export function toDAPThreadId(localId: string): number {
  const directId = parseInt(localId, 10);
  if (isNaN(directId)) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidThreadId,
      `Invalid thread id: ${localId}`,
      { threadId: localId },
    );
  }
  return directId;
}