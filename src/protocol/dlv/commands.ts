/**
 * Delve auxiliary command groups (info / checkpoint / config / debug ops /
 * target). Extracted from `DlvClient` so the client keeps only the core
 * DebugProtocol command surface.
 */

import type { DlvRpcClient } from "./rpc.js";
import type { DlvCheckpoint } from "./types.js";
import * as infoApi from "./api/info.js";
import * as checkpointApi from "./api/checkpoint.js";
import * as configApi from "./api/config.js";
import * as debuggerApi from "./api/debugger.js";
import * as miscApi from "./api/misc.js";

export interface DlvCommandsHost {
  rpc: DlvRpcClient;
  ensureConnected(): void;
  clearBreakpointsState(): void;
}

export function createDlvCommands(host: DlvCommandsHost) {
  return {
    async listFunctions(filter?: string): Promise<string[]> {
      host.ensureConnected();
      return infoApi.listFunctions(host.rpc, filter);
    },

    async listPackages(filter?: string): Promise<string[]> {
      host.ensureConnected();
      return infoApi.listPackages(host.rpc, filter);
    },

    async listSources(filter?: string): Promise<string[]> {
      host.ensureConnected();
      return infoApi.listSources(host.rpc, filter);
    },

    async listTypes(filter?: string): Promise<string[]> {
      host.ensureConnected();
      const types = await infoApi.listTypes(host.rpc, filter);
      return (types || []).map((t) => t.name);
    },

    async listLibraries(): Promise<infoApi.DlvLibrary[]> {
      host.ensureConnected();
      return infoApi.listLibraries(host.rpc);
    },

    async showSource(locspec?: string): Promise<infoApi.DlvSourceLocation> {
      host.ensureConnected();
      return infoApi.listSource(host.rpc, locspec);
    },

    async createCheckpoint(note?: string): Promise<DlvCheckpoint> {
      host.ensureConnected();
      return checkpointApi.createCheckpoint(host.rpc, note);
    },

    async listCheckpoints(): Promise<DlvCheckpoint[]> {
      host.ensureConnected();
      return checkpointApi.listCheckpoints(host.rpc);
    },

    async clearCheckpoint(id: number): Promise<void> {
      host.ensureConnected();
      await checkpointApi.clearCheckpoint(host.rpc, id);
    },

    async getConfig(): Promise<configApi.DlvDebuggerConfig> {
      host.ensureConnected();
      return configApi.getConfig(host.rpc);
    },

    async setConfig(config: Partial<configApi.DlvDebuggerConfig>): Promise<void> {
      host.ensureConnected();
      await configApi.setConfig(host.rpc, config);
    },

    async restart(position?: string, resetArgs = false, newArgs?: string[]): Promise<void> {
      host.ensureConnected();
      await debuggerApi.restart(host.rpc, position, resetArgs, newArgs);
      // Clear breakpoint map as restart may discard breakpoints
      host.clearBreakpointsState();
    },

    async dumpCore(outputPath: string): Promise<void> {
      host.ensureConnected();
      await miscApi.dumpCore(host.rpc, outputPath);
    },

    async rebuild(): Promise<void> {
      host.ensureConnected();
      await miscApi.rebuild(host.rpc);
    },

    async getTarget(): Promise<miscApi.DlvTarget> {
      host.ensureConnected();
      return miscApi.getTarget(host.rpc);
    },
  };
}

export type DlvCommands = ReturnType<typeof createDlvCommands>;
