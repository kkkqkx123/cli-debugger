/**
 * DAP breakpoint management: set/remove/clear/enable/disable/info plus the
 * per-source re-sync and exception-filter negotiation sent to the adapter.
 */

import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { BreakpointInfo } from "../../types/debug.js";
import type { ExtendedBreakpointInfo } from "../extended.js";
import type { BaseDAPClient } from "./client.js";

export async function setBreakpoint(
  client: BaseDAPClient,
  location: string,
  condition?: string,
  type?:
    | "line"
    | "method-entry"
    | "method-exit"
    | "exception"
    | "field-access"
    | "field-modify"
    | "class-load"
    | "class-unload"
    | "thread-start"
    | "thread-death",
  hitCount?: number,
): Promise<string> {
  // Adapter-specific hitCondition syntax (default `=N`; debugpy uses `N`).
  const hitCondition =
    hitCount && hitCount > 0 ? client.formatHitCondition(hitCount) : undefined;
  // Handle method-entry breakpoints via DAP setFunctionBreakpoints
  if (type === "method-entry") {
    const bpId = `function_bp_${client.nextBreakpointId++}`;
    const response = await client.sendDAPRequest("setFunctionBreakpoints", {
      breakpoints: [
        {
          name: location,
          condition,
          ...(hitCondition ? { hitCondition } : {}),
        },
      ],
    });
    const body = response.body as { breakpoints?: Array<{ id?: number }> } | undefined;
    const dapId = body?.breakpoints?.[0]?.id ?? 0;
    client.breakpointMap.set(bpId, {
      id: bpId,
      dapId,
      location,
      enabled: true,
      hitCount: 0,
      condition,
      hitCondition,
    });
    return bpId;
  }

  // Handle exception breakpoints separately via DAP setExceptionBreakpoints
  if (type === "exception") {
    // location is the requested exception filter name/alias; resolve it
    // against the filters advertised by the adapter.
    const requested = location || "uncaught";
    const dapFilter = resolveExceptionFilter(client, requested);
    // Track the exception breakpoint
    const bpId = `exception_bp_${client.nextBreakpointId++}`;
    client.exceptionBreakpointMap.set(requested, { bpId, dapFilter });
    client.breakpointMap.set(bpId, {
      id: bpId,
      dapId: 0,
      location,
      enabled: true,
      hitCount: 0,
    });
    // DAP setExceptionBreakpoints replaces the whole filter set, so
    // re-sync all currently tracked filters.
    await syncExceptionBreakpoints(client);
    return bpId;
  }

  // Parse location: "file:line" (DAP uses source + line)
  const { sourcePath, line } = client.parseFileLocation(location);

  // Create the breakpoint entry before syncing with DAP adapter
  const bpId = `bp_${client.nextBreakpointId++}`;
  client.breakpointMap.set(bpId, {
    id: bpId,
    dapId: 0,
    location: `${sourcePath}:${line}`,
    enabled: true,
    hitCount: 0,
    condition,
    hitCondition,
  });

  // Register in source tracking map
  let sourceBps = client.breakpointSourceMap.get(sourcePath);
  if (!sourceBps) {
    sourceBps = new Set();
    client.breakpointSourceMap.set(sourcePath, sourceBps);
  }
  sourceBps.add(bpId);

  // Sync ALL breakpoints for this source with the DAP adapter (replaces all previous)
  await resolveDAPBreakpoints(client, sourcePath);

  return bpId;
}

export async function removeBreakpoint(client: BaseDAPClient, id: string): Promise<void> {
  // Check exception breakpoints first
  for (const [requested, entry] of client.exceptionBreakpointMap.entries()) {
    if (entry.bpId === id) {
      client.exceptionBreakpointMap.delete(requested);
      client.breakpointMap.delete(id);
      // DAP setExceptionBreakpoints replaces the whole filter set, so
      // re-sync the remaining filters with the adapter.
      if (client.isConnected()) {
        await syncExceptionBreakpoints(client);
      }
      return;
    }
  }
  const bp = client.breakpointMap.get(id);
  if (!bp) {
    return;
  }

  // Extract source path from location
  const { sourcePath } = client.parseFileLocation(bp.location);

  client.breakpointMap.delete(id);

  // Remove from source tracking map
  const sourceBps = client.breakpointSourceMap.get(sourcePath);
  if (sourceBps) {
    sourceBps.delete(id);
    if (sourceBps.size === 0) {
      client.breakpointSourceMap.delete(sourcePath);
    }
  }

  // Re-sync with DAP adapter: send updated breakpoint list for this source
  if (client.isConnected()) {
    await resolveDAPBreakpoints(client, sourcePath);
  }
}

export async function clearBreakpoints(client: BaseDAPClient): Promise<void> {
  const hadExceptionBps = client.exceptionBreakpointMap.size > 0;
  client.breakpointMap.clear();
  client.exceptionBreakpointMap.clear();
  client.breakpointSourceMap.clear();
  // DAP doesn't have a clearBreakpoints command.
  // Line breakpoints are cleared per-source file; exception filters stay
  // active in the adapter until told otherwise, so re-sync them (empty).
  if (hadExceptionBps && client.isConnected()) {
    await syncExceptionBreakpoints(client).catch(() => {
      // Best-effort sync on clear
    });
  }
}

/**
 * Enable a breakpoint by ID.
 * DAP doesn't have a native enable/disable command, so we simulate it
 * by toggling the local enabled flag and re-syncing the breakpoints.
 */
export async function enableBreakpoint(client: BaseDAPClient, id: string): Promise<void> {
  const bp = client.breakpointMap.get(id);
  if (!bp) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Breakpoint ${id} not found`,
      { id },
    );
  }
  if (bp.enabled) return;

  bp.enabled = true;

  // Re-sync the source file's breakpoints with DAP adapter
  try {
    if (client.isConnected()) {
      const { sourcePath } = client.parseFileLocation(bp.location);
      await resolveDAPBreakpoints(client, sourcePath);
    }
  } catch {
    // If re-sync fails, revert the flag
    bp.enabled = false;
    throw new APIError(
      ErrorType.ProtocolError,
      ErrorCodes.ProtocolError,
      `Failed to enable breakpoint ${id}`,
      { id },
    );
  }
}

/**
 * Disable a breakpoint by ID.
 * DAP doesn't have a native enable/disable command, so we simulate it
 * by toggling the local enabled flag and re-syncing the breakpoints.
 */
export async function disableBreakpoint(client: BaseDAPClient, id: string): Promise<void> {
  const bp = client.breakpointMap.get(id);
  if (!bp) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Breakpoint ${id} not found`,
      { id },
    );
  }
  if (!bp.enabled) return;

  bp.enabled = false;

  // Re-sync the source file's breakpoints with DAP adapter (excluding this one)
  try {
    if (client.isConnected()) {
      const { sourcePath } = client.parseFileLocation(bp.location);
      await resolveDAPBreakpoints(client, sourcePath);
    }
  } catch {
    // If re-sync fails, revert the flag
    bp.enabled = true;
    throw new APIError(
      ErrorType.ProtocolError,
      ErrorCodes.ProtocolError,
      `Failed to disable breakpoint ${id}`,
      { id },
    );
  }
}

export async function breakpoints(client: BaseDAPClient): Promise<BreakpointInfo[]> {
  return Array.from(client.breakpointMap.values()).map((bp) => ({
    id: bp.id,
    location: bp.location,
    enabled: bp.enabled,
    hitCount: bp.hitCount,
    ...(bp.condition ? { condition: bp.condition } : {}),
    ...(bp.hitCondition ? { hitCondition: bp.hitCondition } : {}),
  }));
}

export async function getBreakpointInfo(
  client: BaseDAPClient,
  id: string,
): Promise<ExtendedBreakpointInfo> {
  if (!client.isConnected()) {
    throw new APIError(
      ErrorType.ConnectionError,
      ErrorCodes.ConnectionClosed,
      "Not connected",
    );
  }
  // Check exception breakpoints first
  for (const [, entry] of client.exceptionBreakpointMap.entries()) {
    if (entry.bpId === id) {
      const bp = client.breakpointMap.get(id);
      if (!bp) break;
      return {
        id: bp.id,
        location: bp.location,
        enabled: bp.enabled,
        hitCount: bp.hitCount || 0,
        ignoreCount: 0,
        condition: null,
      };
    }
  }
  const bp = client.breakpointMap.get(id);
  if (!bp) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Breakpoint ${id} not found`,
      { id },
    );
  }
  return {
    id: bp.id,
    location: bp.location,
    enabled: bp.enabled,
    hitCount: bp.hitCount || 0,
    ignoreCount: 0,
    condition: null,
  };
}

/**
 * Resolve a requested exception filter name/alias against the filters
 * advertised by the adapter in the initialize response.
 * Common aliases: uncaught/unhandled -> uncaught, raised/caught -> raised,
 * all/any -> raised. When no filter matches, fall back to the first
 * uncaught-ish filter, then the first advertised filter. When the adapter
 * advertised no filters, pass the request through unchanged.
 */
export function resolveExceptionFilter(client: BaseDAPClient, requested: string): string {
  const filters = client.exceptionBreakpointFilters;
  if (filters.length === 0) return requested;
  const aliasMap: Record<string, string> = {
    uncaught: "uncaught",
    unhandled: "uncaught",
    caught: "caught",
    raised: "raised",
    all: "raised",
    any: "raised",
  };
  const wanted = (aliasMap[requested.toLowerCase()] ?? requested).toLowerCase();
  const exact = filters.find((f) => f.filter.toLowerCase() === wanted);
  if (exact) return exact.filter;
  const partial = filters.find((f) => f.filter.toLowerCase().includes(wanted));
  if (partial) return partial.filter;
  const fallback =
    filters.find((f) => f.filter.toLowerCase().includes("uncaught")) ?? filters[0];
  return fallback ? fallback.filter : requested;
}

/**
 * Push the currently tracked exception filters to the adapter.
 * DAP setExceptionBreakpoints replaces the whole filter set.
 */
export async function syncExceptionBreakpoints(client: BaseDAPClient): Promise<void> {
  const filters = Array.from(
    new Set(
      Array.from(client.exceptionBreakpointMap.values()).map((e) => e.dapFilter),
    ),
  );
  await client.sendDAPRequest("setExceptionBreakpoints", {
    filters,
    exceptionOptions: [],
  });
}

/**
 * Resolve a source path by syncing all enabled breakpoints for the source to
 * the DAP adapter. Breakpoints are set per-source and replaced on every update.
 */
export async function resolveDAPBreakpoints(
  client: BaseDAPClient,
  sourcePath: string,
): Promise<Array<{ id: number; verified: boolean }>> {
  // Get all enabled breakpoints for this source
  const sourceBpIds = client.breakpointSourceMap.get(sourcePath);
  const enabledBps: Array<{ line: number; condition?: string; hitCondition?: string }> = [];

  if (sourceBpIds) {
    for (const bpId of sourceBpIds) {
      const bp = client.breakpointMap.get(bpId);
      if (bp && bp.enabled) {
        // Parse line from location "file:line"
        const { line } = client.parseFileLocation(bp.location);
        enabledBps.push({
          line,
          ...(bp.condition ? { condition: bp.condition } : {}),
          ...(bp.hitCondition ? { hitCondition: bp.hitCondition } : {}),
        });
      }
    }
  }

  // Send all enabled breakpoints for this source to DAP (replaces all previous)
  const response = await client.sendDAPRequest("setBreakpoints", {
    source: { path: sourcePath },
    breakpoints: enabledBps,
  });
  const body = response.body as
    | { breakpoints?: Array<{ id: number; verified: boolean; line: number }> }
    | undefined;

  const dapBps = body?.breakpoints || [];

  // Update the dapId in our local map to match what the adapter assigned
  let i = 0;
  if (sourceBpIds) {
    for (const bpId of sourceBpIds) {
      const bp = client.breakpointMap.get(bpId);
      if (bp && bp.enabled && i < dapBps.length) {
        const dapBp = dapBps[i];
        if (dapBp) {
          bp.dapId = dapBp.id;
        }
      }
      i++;
    }
  }

  return dapBps;
}