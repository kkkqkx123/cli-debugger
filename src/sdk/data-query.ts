/**
 * Data-query collaborator for the {@link Debugger} SDK facade.
 *
 * Groups the read-only inspection methods (locals/stack/threads/evaluate/type &
 * symbol lookup/…) so the main `Debugger` class stays a thin facade. Each method
 * mirrors the previous `Debugger` implementation exactly and only depends on the
 * small {@link DataQueryHost} surface.
 */

import { commandError, ErrorCodes } from "../protocol/errors.js";
import type { DebugProtocol } from "../protocol/base.js";
import type {
  ExtendedDebugProtocol,
  EvalOptions,
  EvalResult,
  ExpandedVariable,
  TypeInfo,
  SymbolInfo,
  TargetMetadata,
  ThreadBatchInfo,
} from "../protocol/extended.js";
import type { ThreadInfo, StackFrame, Variable } from "../types/debug.js";
import type { QueryModule, VariableDetail } from "./query/index.js";
import type {
  InspectOptions,
  LocalsOptions,
  SymbolQueryOptions,
  TypeInfoOptions,
} from "./debugger-types.js";

/** Minimal surface the data-query collaborator needs from the facade. */
export interface DataQueryHost {
  requireClient(): DebugProtocol;
  requireExtendedClient(): ExtendedDebugProtocol;
  resolveThreadId(threadId?: string): Promise<string>;
  getActiveFrameIndex(): number;
  getProtocolName(): string;
  getQuery(): QueryModule;
}

export function createDataQuery(host: DataQueryHost) {
  return {
    async locals(
      optionsOrThreadId?: LocalsOptions | string,
      frameIndex?: number,
    ): Promise<Variable[]> {
      const client = host.requireClient();
      const isOptions = typeof optionsOrThreadId === "object";
      const threadId = isOptions ? optionsOrThreadId.threadId : optionsOrThreadId;
      const fi = isOptions ? optionsOrThreadId.frameIndex : frameIndex;
      const tid = await host.resolveThreadId(threadId);
      const resolvedFrame = fi ?? host.getActiveFrameIndex();
      return client.locals(tid, resolvedFrame);
    },

    async evaluate(expression: string, options?: EvalOptions): Promise<EvalResult> {
      const client = host.requireExtendedClient();
      const tid = await host.resolveThreadId();
      const frameIndex = host.getActiveFrameIndex();

      if (typeof client.eval !== "function") {
        throw commandError(
          ErrorCodes.UnsupportedCommand,
          `Expression evaluation is not supported by the '${host.getProtocolName()}' protocol`,
        );
      }

      return client.eval(expression, tid, frameIndex, options);
    },

    async inspect(name: string, options?: InspectOptions): Promise<VariableDetail | undefined> {
      return host.getQuery().variable(name, {
        threadId: options?.threadId,
        frameIndex: options?.frameIndex,
        depth: options?.depth,
      });
    },

    async fields(objectId: string): Promise<Variable[]> {
      return host.requireClient().fields(objectId);
    },

    async expand(objectId: string, depth = 1): Promise<ExpandedVariable[]> {
      const client = host.requireExtendedClient();
      if (typeof client.expandVariable !== "function") {
        throw commandError(
          ErrorCodes.UnsupportedCommand,
          `Variable expansion is not supported by the '${host.getProtocolName()}' protocol`,
        );
      }
      return client.expandVariable(objectId, depth);
    },

    async getTypeInfo(
      typeName: string,
      optionsOrIncludeFields?: TypeInfoOptions | boolean,
      includeTemplateArgs?: boolean,
    ): Promise<TypeInfo> {
      const client = host.requireExtendedClient();
      if (typeof client.getTypeInfo !== "function") {
        throw commandError(
          ErrorCodes.UnsupportedCommand,
          `Type information is not supported by the '${host.getProtocolName()}' protocol`,
        );
      }
      const isOptions = typeof optionsOrIncludeFields === "object";
      const includeFields = isOptions ? optionsOrIncludeFields.includeFields : optionsOrIncludeFields;
      const templateArgs = isOptions ? optionsOrIncludeFields.includeTemplateArgs : includeTemplateArgs;
      return client.getTypeInfo(typeName, includeFields, templateArgs);
    },

    async getSymbol(
      optionsOrThreadId?: SymbolQueryOptions | string,
      frameIndex?: number,
      symbolName?: string,
      fuzzyMatch?: boolean,
    ): Promise<SymbolInfo> {
      const client = host.requireExtendedClient();
      if (typeof client.getSymbol !== "function") {
        throw commandError(
          ErrorCodes.UnsupportedCommand,
          `Symbol information is not supported by the '${host.getProtocolName()}' protocol`,
        );
      }
      const isOptions = typeof optionsOrThreadId === "object";
      const threadId = isOptions ? optionsOrThreadId.threadId : optionsOrThreadId;
      const fi = isOptions ? optionsOrThreadId.frameIndex : frameIndex;
      const name = isOptions ? optionsOrThreadId.symbolName : symbolName;
      const fuzzy = isOptions ? optionsOrThreadId.fuzzyMatch : fuzzyMatch;
      const tid = await host.resolveThreadId(threadId);
      const resolvedFrame = fi ?? host.getActiveFrameIndex();
      return client.getSymbol(tid, resolvedFrame, name, fuzzy);
    },

    async getTargetMetadata(): Promise<TargetMetadata> {
      const client = host.requireExtendedClient();
      if (typeof client.getTargetMetadata !== "function") {
        throw commandError(
          ErrorCodes.UnsupportedCommand,
          `Target metadata is not supported by the '${host.getProtocolName()}' protocol`,
        );
      }
      return client.getTargetMetadata();
    },

    async getThreadBatchInfo(threadId?: string): Promise<ThreadBatchInfo> {
      const client = host.requireExtendedClient();
      if (typeof client.getThreadBatchInfo !== "function") {
        throw commandError(
          ErrorCodes.UnsupportedCommand,
          `Thread batch information is not supported by the '${host.getProtocolName()}' protocol`,
        );
      }
      const tid = await host.resolveThreadId(threadId);
      return client.getThreadBatchInfo(tid);
    },

    async threads(): Promise<ThreadInfo[]> {
      return host.requireClient().threads();
    },

    async stack(threadId?: string): Promise<StackFrame[]> {
      const client = host.requireClient();
      const tid = await host.resolveThreadId(threadId);
      return client.stack(tid);
    },

    async threadState(threadId?: string): Promise<string> {
      const client = host.requireClient();
      const tid = await host.resolveThreadId(threadId);
      return client.threadState(tid);
    },

    async setField(objectId: string, fieldId: string, value: unknown): Promise<void> {
      const client = host.requireClient();
      await client.setField(objectId, fieldId, value);
    },
  };
}

export type DataQuery = ReturnType<typeof createDataQuery>;
