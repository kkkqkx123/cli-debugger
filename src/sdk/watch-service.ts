/**
 * Polling-based watchers for the Debugger facade
 *
 * watchVariable / watchExpression were extracted from the monolithic Debugger
 * so the polling/compare callbacks live in a focused service. The facade
 * supplies access to the session manager, protocol clients and protocol name.
 */

import { commandError, ErrorCodes } from "../protocol/errors.js";
import type { DebugProtocol } from "../protocol/base.js";
import type { ExtendedDebugProtocol, EvalResult } from "../protocol/extended.js";
import type { SessionManager } from "../session/manager.js";
import { startWatch } from "./debugger-watch.js";
import type { WatchHandle, WatchOptions } from "./debugger-types.js";

/** Variable/expression watchers for the Debugger facade */
export class DebuggerWatch {
  constructor(
    private readonly manager: SessionManager,
    private readonly requireClient: () => DebugProtocol,
    private readonly requireExtendedClient: () => ExtendedDebugProtocol,
    private readonly protocolName: () => string,
  ) {}

  async watchVariable(
    name: string,
    callback: (newValue: unknown, oldValue: unknown) => void,
    options?: WatchOptions,
  ): Promise<WatchHandle> {
    let lastValue: unknown = undefined;

    return startWatch(
      async () => {
        const tid = options?.threadId ?? this.manager.getActiveThread();
        const frameIndex = options?.frameIndex ?? this.manager.getActiveFrameIndex();
        if (!tid) return;
        const locals = await this.requireClient().locals(tid, frameIndex);
        const variable = locals.find((v) => v.name === name);
        if (variable) {
          const newValue = variable.value;
          if (!Object.is(newValue, lastValue)) {
            const old = lastValue;
            lastValue = newValue;
            callback(newValue, old);
          }
        }
      },
      {
        interval: options?.intervalMs ?? options?.interval ?? 200,
        timeout: options?.timeoutMs ?? options?.timeout ?? 30000,
      },
    );
  }

  async watchExpression(
    expr: string,
    callback: (result: EvalResult, oldResult: EvalResult | undefined) => void,
    options?: WatchOptions,
  ): Promise<WatchHandle> {
    const client = this.requireExtendedClient();
    if (typeof client.eval !== "function") {
      throw commandError(
        ErrorCodes.UnsupportedCommand,
        `Expression evaluation is not supported by the '${this.protocolName()}' protocol`,
      );
    }

    let lastResult: EvalResult | undefined;
    return startWatch(
      async () => {
        const tid = options?.threadId ?? this.manager.getActiveThread();
        const frameIndex = options?.frameIndex ?? this.manager.getActiveFrameIndex();
        if (!tid) return;
        const evalFn = client.eval;
        if (evalFn === undefined) return;
        const result = await evalFn(expr, tid, frameIndex);
        const serialized = JSON.stringify(result.value);
        if (serialized !== JSON.stringify(lastResult?.value)) {
          const old = lastResult;
          lastResult = result;
          callback(result, old);
        }
      },
      {
        interval: options?.intervalMs ?? options?.interval ?? 500,
        timeout: options?.timeoutMs ?? options?.timeout ?? 30000,
      },
    );
  }
}
