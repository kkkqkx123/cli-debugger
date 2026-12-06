/**
 * DAP lifecycle / advanced-query extensions: exception info, loaded sources,
 * breakpoint locations, terminate and modules.
 */

import type { BaseDAPClient } from "./client.js";

export async function exceptionInfo(
  client: BaseDAPClient,
  threadId: string,
): Promise<{
  id: number;
  description: string;
  breakMode: string;
  details?: {
    message?: string;
    typeName?: string;
    stackTrace?: string;
  };
}> {
  const dapThreadId = client.toDAPThreadId(threadId);
  const response = await client.sendDAPRequest("exceptionInfo", {
    threadId: dapThreadId,
  });
  const body = response.body as
    | {
        exceptionId?: number;
        description?: string;
        breakMode?: string;
        details?: { message?: string; typeName?: string; stackTrace?: string };
      }
    | undefined;
  return {
    id: body?.exceptionId ?? 0,
    description: body?.description ?? "",
    breakMode: body?.breakMode ?? "unhandled",
    details: body?.details,
  };
}

export async function loadedSources(client: BaseDAPClient): Promise<string[]> {
  const response = await client.sendDAPRequest("loadedSources");
  const body = response.body as
    | { sources?: Array<{ path?: string; name?: string }> }
    | undefined;
  if (!body?.sources) {
    return [];
  }
  return body.sources.map((s) => s.path ?? s.name ?? "unknown");
}

export async function breakpointLocations(
  client: BaseDAPClient,
  sourcePath: string,
  line?: number,
): Promise<number[]> {
  const args: Record<string, unknown> = {
    source: { path: sourcePath },
  };
  if (line !== undefined) {
    args["line"] = line;
  }
  const response = await client.sendDAPRequest("breakpointLocations", args);
  const body = response.body as { breakpoints?: Array<{ line: number }> } | undefined;
  if (!body?.breakpoints) {
    return [];
  }
  return body.breakpoints.map((bp) => bp.line);
}

export async function terminate(client: BaseDAPClient, restart?: boolean): Promise<void> {
  await client.sendDAPRequest("terminate", {
    restart: restart ?? false,
  });
}

export async function modules(client: BaseDAPClient): Promise<
  Array<{
    id: number | string;
    name: string;
    path?: string;
    version?: string;
    isOptimized?: boolean;
  }>
> {
  const response = await client.sendDAPRequest("modules");
  const body = response.body as
    | {
        modules?: Array<{
          id: number | string;
          name: string;
          path?: string;
          version?: string;
          isOptimized?: boolean;
        }>;
      }
    | undefined;
  return body?.modules ?? [];
}