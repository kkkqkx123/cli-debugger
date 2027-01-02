/**
 * Delve goroutine "view" queries (pagination / filtering / grouping / labels).
 * Extracted from `DlvClient`; these are read-only projections over the
 * goroutine API plus the shared mappers.
 */

import type { ThreadInfo } from "../../types/debug.js";
import type { DlvFilterKind } from "./types.js";
import type { DlvRpcClient } from "./rpc.js";
import * as goroutineApi from "./api/goroutine.js";
import { goroutineToThreadInfo } from "./mappers.js";

export interface ThreadViewsHost {
  rpc: DlvRpcClient;
  ensureConnected(): void;
}

export function createThreadViews(host: ThreadViewsHost) {
  return {
    async threadsPaginated(
      start = 0,
      count = 100,
    ): Promise<{ threads: ThreadInfo[]; nextIndex: number; hasMore: boolean }> {
      host.ensureConnected();

      const result = await goroutineApi.listGoroutines(host.rpc, start, count);
      const threads = result.Goroutines.map((g) => goroutineToThreadInfo(g));

      return {
        threads,
        nextIndex: result.Nextg,
        hasMore: result.Nextg >= 0,
      };
    },

    async threadsFiltered(params: {
      start?: number;
      count?: number;
      labels?: Record<string, string>;
      filter?: { kind: DlvFilterKind; arg: string | number | boolean };
    }): Promise<ThreadInfo[]> {
      host.ensureConnected();

      const result = await goroutineApi.listGoroutinesFiltered(host.rpc, params);
      return result.Goroutines.map((g) => goroutineToThreadInfo(g));
    },

    async threadsGrouped(
      groupBy: "userloc" | "curloc" | "goloc" | "startloc" | "running" | "user",
    ): Promise<Map<string, ThreadInfo[]>> {
      host.ensureConnected();

      const result = await goroutineApi.listGoroutinesGrouped(host.rpc, groupBy);
      const groupMap = goroutineApi.groupByToMap(result);

      const resultMap = new Map<string, ThreadInfo[]>();
      for (const [group, ids] of groupMap) {
        const threads: ThreadInfo[] = [];
        for (const id of ids) {
          try {
            const g = await goroutineApi.getGoroutine(host.rpc, id);
            threads.push(goroutineToThreadInfo(g));
          } catch {
            // Skip if goroutine no longer exists
          }
        }
        resultMap.set(group, threads);
      }

      return resultMap;
    },

    async runningThreads(): Promise<ThreadInfo[]> {
      host.ensureConnected();

      const result = await goroutineApi.listRunningGoroutines(host.rpc);
      return result.Goroutines.map((g) => goroutineToThreadInfo(g));
    },

    async getThreadLabels(threadId: string): Promise<Record<string, string>> {
      host.ensureConnected();

      const goroutineId = parseInt(threadId, 10);
      return goroutineApi.getGoroutineLabels(host.rpc, goroutineId);
    },
  };
}

export type ThreadViews = ReturnType<typeof createThreadViews>;
