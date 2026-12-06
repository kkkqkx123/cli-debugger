/**
 * DAP event mapping and event-pump helpers.
 *
 * Extracted from BaseDAPClient so the facade stays small. Stop-reason
 * mapping, push-consumer handling and queue semantics are unchanged.
 */

import type { DebugEvent } from "../../types/debug.js";
import type { BaseDAPClient } from "./client.js";
import type { DAPEvent } from "./transport.js";

/** Wait for the next queued DAP event. */
export async function waitForEvent(
  client: BaseDAPClient,
  timeout?: number,
): Promise<DebugEvent | null> {
  return client.events.waitForEvent(timeout ?? client.config.timeout, () => client.connected);
}

/** Drain all queued events without waiting. */
export function drainEvents(client: BaseDAPClient): DebugEvent[] {
  return client.events.drain();
}

/** Register (or clear) an event-push consumer. */
export function setEventHandler(
  client: BaseDAPClient,
  handler: ((event: DebugEvent) => void) | null,
): void {
  client.events.setEventHandler(handler);
}

/** Wait for the next stop-type event (breakpoint/step/pause/exception/stopped/terminated). */
export async function waitForStopEvent(
  client: BaseDAPClient,
  timeout?: number,
): Promise<DebugEvent | null> {
  return client.events.waitForStopEvent(timeout ?? client.config.timeout, () => client.connected);
}

/** Map a DAP "stopped" event into a DebugEvent and enqueue it. */
export function handleStoppedEvent(client: BaseDAPClient, event: DAPEvent): void {
  const body = event.body as
    | { threadId?: number; reason?: string; hitBreakpointIds?: number[] }
    | undefined;
  const threadId = body?.threadId !== undefined ? client.toLocalThreadId(body.threadId) : "unknown";
  const reason = body?.reason || "unknown";

  // Update hit counts for breakpoints
  if (body?.hitBreakpointIds) {
    for (const dapBpId of body.hitBreakpointIds) {
      for (const [, bp] of client.breakpointMap) {
        if (bp.dapId === dapBpId) {
          bp.hitCount++;
        }
      }
    }
  }

  client.events.enqueue({
    type: mapStopReason(reason),
    threadId,
    location: reason,
    timestamp: new Date(),
    data: event.body,
  });
}

/** Normalize a DAP stop reason into the DebugEvent type set. */
export function mapStopReason(reason: string): DebugEvent["type"] {
  const normalized = reason.toLowerCase();
  if (normalized === "exception") return "exception";
  if (normalized === "pause") return "pause";
  if (normalized === "step" || normalized === "next" || normalized.startsWith("step")) {
    return "step";
  }
  if (normalized.includes("breakpoint") || normalized === "entry") {
    return "breakpoint";
  }
  return "stopped";
}

export function handleContinuedEvent(client: BaseDAPClient, event: DAPEvent): void {
  const body = event.body as { threadId?: number } | undefined;
  const threadId = body?.threadId !== undefined ? client.toLocalThreadId(body.threadId) : "unknown";

  client.events.enqueue({
    type: "state",
    threadId,
    location: "continued",
    timestamp: new Date(),
    data: event.body,
  });
}

export function handleOutputEvent(client: BaseDAPClient, event: DAPEvent): void {
  const body = event.body as
    | { output?: string; category?: string; threadId?: number }
    | undefined;
  const threadId = body?.threadId !== undefined ? client.toLocalThreadId(body.threadId) : "unknown";

  client.events.enqueue({
    type: "output",
    threadId,
    location: "output",
    timestamp: new Date(),
    data: [body?.output || ""],
  });
}

/** DAP breakpoint events are verification notices; hits arrive via stopped events. */
export function handleBreakpointEvent(_client: BaseDAPClient, _event: DAPEvent): void {
  // No-op: breakpoint hits are handled through stopped events.
}

export function handleTerminatedEvent(client: BaseDAPClient): void {
  client.events.enqueue({
    type: "terminated",
    threadId: "",
    location: "terminated",
    timestamp: new Date(),
    data: {},
  });
  client.connected = false;
}

export function handleThreadEvent(client: BaseDAPClient, event: DAPEvent): void {
  const body = event.body as { threadId?: number; reason?: string } | undefined;
  const threadId = body?.threadId !== undefined ? client.toLocalThreadId(body.threadId) : "unknown";

  client.events.enqueue({
    type: "thread",
    threadId,
    location: body?.reason || "started",
    timestamp: new Date(),
    data: event.body,
  });
}

export function handleProcessEvent(client: BaseDAPClient, event: DAPEvent): void {
  const body = event.body as { systemProcessId?: number; name?: string } | undefined;
  if (
    body?.systemProcessId !== undefined &&
    Number.isInteger(body.systemProcessId) &&
    body.systemProcessId > 0
  ) {
    client.targetProcessId = body.systemProcessId;
  }
  if (body?.name !== undefined) {
    client.targetProcessName = body.name;
  }
}