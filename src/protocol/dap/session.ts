/**
 * DAP session lifecycle: transport wiring, initialize/launch handshake and
 * adapter capability negotiation.
 */

import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { BaseDAPClient } from "./client.js";
import { DAPTransport, type DAPEvent } from "./transport.js";
import {
  hostingFromDebugConfig,
  startHostedAdapter,
  stopHostedAdapter,
} from "./hosting.js";
import {
  handleStoppedEvent,
  handleContinuedEvent,
  handleOutputEvent,
  handleBreakpointEvent,
  handleTerminatedEvent,
  handleThreadEvent,
  handleProcessEvent,
} from "./events.js";

/** Connect to the DAP adapter and complete initialize/launch/configurationDone. */
export async function connect(client: BaseDAPClient): Promise<void> {
  if (client.connected) {
    return;
  }

  // Start a hosted adapter when adapterHosting is configured. A spawn or
  // port-wait failure surfaces as a ConnectionError before any transport
  // traffic; the handle is cleaned up in the failure path below.
  const hosting = hostingFromDebugConfig(client.config);
  if (hosting !== undefined) {
    client.hostedAdapter = await startHostedAdapter(hosting, {
      adapterName: client.adapterConfig.name,
    });
    client.hostedAdapter.onExit(() => {
      // The adapter died mid-session: fail fast and release the transport.
      // close() stays safe to call afterwards (stop() is idempotent and
      // the transport reference is already cleared here).
      client.connected = false;
      const transport = client.transport;
      client.transport = null;
      if (transport !== null) {
        void transport.close().catch(() => undefined);
      }
    });
  }

  const transport = new DAPTransport(
    client.config.host,
    client.config.port,
    client.config.timeout,
  );

  // Register event handlers before connecting
  transport.onEvent("stopped", (event: DAPEvent) => handleStoppedEvent(client, event));
  transport.onEvent("continued", (event: DAPEvent) => handleContinuedEvent(client, event));
  transport.onEvent("output", (event: DAPEvent) => handleOutputEvent(client, event));
  transport.onEvent("breakpoint", (event: DAPEvent) => handleBreakpointEvent(client, event));
  transport.onEvent("terminated", () => handleTerminatedEvent(client));
  transport.onEvent("exited", () => handleTerminatedEvent(client));
  transport.onEvent("thread", (event: DAPEvent) => handleThreadEvent(client, event));
  transport.onEvent("process", (event: DAPEvent) => handleProcessEvent(client, event));

  // With TCP probing disabled (single-connection adapters such as
  // netcoredbg --server would lose their one connection slot to the
  // probe), the port may not be listening yet at this point: retry the
  // transport connection until the hosting waitFor deadline instead.
  const retryDeadline =
    hosting !== undefined && hosting.probe === false
      ? Date.now() + (hosting.waitFor ?? 10000)
      : null;
  for (;;) {
    try {
      await transport.connect();
      break;
    } catch (error) {
      if (retryDeadline === null || Date.now() >= retryDeadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, hosting?.pollIntervalMs ?? 100));
    }
  }
  client.transport = transport;

  try {
    // Register the initialized listener BEFORE the initialize request: some
    // adapters (e.g. rdbg) emit the event immediately after the initialize
    // response, before the launch/attach request is even sent. Registering
    // it late loses the event and turns the handshake into an opaque
    // timeout on conforming adapters.
    const initializedPromise = new Promise<void>((resolve) => {
      transport.onEvent("initialized", () => resolve());
    });

    // Step 1: Initialize
    const initResponse = await transport.sendRequest("initialize", {
      clientID: "cli-debugger-sdk",
      clientName: "CLI Debugger SDK",
      adapterID: client.adapterConfig.name,
      locale: "en",
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: "path",
      supportsVariableType: true,
      supportsVariablePaging: false,
      supportsRunInTerminalRequest: false,
      supportsMemoryReferences: false,
      supportsProgressReporting: false,
      supportsInvalidatedEvent: false,
    });

    if (initResponse.body && typeof initResponse.body === "object") {
      const body = initResponse.body as Record<string, unknown>;
      client.adapterID = (body["adapterID"] as string) || client.adapterConfig.name;
      parseCapabilities(client, body);
    }

    // Step 2: Launch/Attach + wait for the "initialized" event.
    // Use the "request" field from launchConfig to determine the command.
    // Some adapters (e.g. debugpy) defer the launch/attach response until
    // after configurationDone, so success of the launch request alone does
    // not resolve; instead we race the initialized event against a launch
    // failure and the configured timeout, so a broken launch surfaces as a
    // clear error instead of an opaque timeout on the next command.
    const launchRequest = (client.adapterConfig.launchConfig["request"] as string) || "launch";
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(
              new APIError(
                ErrorType.ConnectionError,
                ErrorCodes.ConnectionTimeout,
                `DAP adapter did not emit the 'initialized' event within ${client.config.timeout}ms`,
                { adapter: client.adapterConfig.name, timeout: client.config.timeout },
              ),
            ),
          ),
        client.config.timeout,
      );
      void initializedPromise.then(() => finish(resolve));
      transport
        .sendRequest(launchRequest, {
          ...client.adapterConfig.launchConfig,
          noDebug: false,
        })
        .then(
          () => {
            // Response may be deferred by some adapters; keep waiting for
            // the initialized event.
          },
          (err) =>
            finish(() =>
              reject(
                err instanceof APIError
                  ? err
                  : new APIError(
                      ErrorType.ConnectionError,
                      ErrorCodes.ConnectionFailed,
                      `Failed to ${launchRequest} debug target: ${err instanceof Error ? err.message : String(err)}`,
                      { adapter: client.adapterConfig.name, request: launchRequest },
                      err,
                    ),
              ),
            ),
        );
    });

    // Step 5: ConfigurationDone
    await transport.sendRequest("configurationDone");

    // DAP doesn't support framesAt1 based on our initialize request
    client.connected = true;
  } catch (err) {
    await transport.close();
    client.transport = null;
    const hosted = client.hostedAdapter;
    client.hostedAdapter = null;
    await stopHostedAdapter(hosted);
    throw err;
  }
}

/** Gracefully stop the adapter and clear local state. */
export async function close(client: BaseDAPClient): Promise<void> {
  if (client.connected && client.transport) {
    try {
      // Send DAP disconnect request before closing the connection
      await client.transport.sendRequest("disconnect", {
        restart: false,
        terminateDebuggee: false,
      });
    } catch {
      // Ignore disconnect errors (adapter may already be closing)
    }
  }
  client.connected = false;
  if (client.transport) {
    const transport = client.transport;
    client.transport = null;
    await transport.close();
  }
  const hosted = client.hostedAdapter;
  client.hostedAdapter = null;
  await stopHostedAdapter(hosted);
  client.events.reset();
  client.breakpointMap.clear();
  client.breakpointSourceMap.clear();
}

/** Whether the transport reports an active connection. */
export function isConnected(client: BaseDAPClient): boolean {
  return client.connected && client.transport !== null && client.transport.isConnected();
}

/**
 * Parse capabilities from the DAP initialize response body.
 */
export function parseCapabilities(client: BaseDAPClient, body: Record<string, unknown>): void {
  const capMap: Record<string, string> = {
    supportsConditionalBreakpoints: "conditionalBreakpoints",
    supportsSetVariable: "setVariable",
    supportsEvaluateForHovers: "evaluate",
    supportsExceptionInfoRequest: "exceptionInfo",
    supportsTerminateRequest: "terminate",
    supportsFunctionBreakpoints: "functionBreakpoints",
    supportsHitConditionalBreakpoints: "hitConditionalBreakpoints",
    supportsSteppingGranularity: "steppingGranularity",
    supportsValueFormattingOptions: "valueFormattingOptions",
    supportsReadMemoryRequest: "readMemory",
    supportsDisassembleRequest: "disassemble",
    supportsStepBack: "supportsStepBack",
  };
  for (const [key, feature] of Object.entries(capMap)) {
    client.adapterCapabilities[feature] = body[key] === true;
  }
  // Cache the advertised exception breakpoint filters for later
  // filter-name negotiation in setBreakpoint(type="exception").
  if (Array.isArray(body["exceptionBreakpointFilters"])) {
    client.exceptionBreakpointFilters = (
      body["exceptionBreakpointFilters"] as Array<Record<string, unknown>>
    )
      .filter(
        (f): f is Record<string, unknown> =>
          typeof f === "object" &&
          f !== null &&
          typeof f["filter"] === "string",
      )
      .map((f) => ({
        filter: f["filter"] as string,
        ...(typeof f["label"] === "string" ? { label: f["label"] as string } : {}),
        ...(f["default"] === true ? { default: true } : {}),
      }));
  } else {
    client.exceptionBreakpointFilters = [];
  }
}