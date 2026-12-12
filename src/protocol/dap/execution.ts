/**
 * DAP execution control: thread discovery, stack inspection, suspend/resume
 * and stepping.
 */

import type { ThreadInfo, StackFrame } from "../../types/debug.js";
import type { BaseDAPClient } from "./client.js";

export async function threads(client: BaseDAPClient): Promise<ThreadInfo[]> {
  const response = await client.sendDAPRequest("threads");
  const body = response.body as { threads: Array<{ id: number; name: string }> } | undefined;
  if (!body || !body.threads) {
    return [];
  }

  return body.threads.map((t) => {
    const localId = client.toLocalThreadId(t.id);
    return {
      id: localId,
      name: t.name,
      state: "unknown",
      status: "unknown",
      isSuspended: false,
      isDaemon: false,
      priority: 0,
      createdAt: new Date(),
    };
  });
}

export async function stack(client: BaseDAPClient, threadId: string): Promise<StackFrame[]> {
  const dapThreadId = client.toDAPThreadId(threadId);
  const response = await client.sendDAPRequest("stackTrace", {
    threadId: dapThreadId,
  });
  const body = response.body as
    | {
        stackFrames?: Array<{
          id: number;
          name: string;
          line: number;
          column: number;
          source?: { path?: string };
          presentationHint?: string;
        }>;
      }
    | undefined;
  if (!body || !body.stackFrames) {
    return [];
  }

  return body.stackFrames.map((f) => ({
    id: String(f.id),
    location: f.source?.path || "unknown",
    method: f.name,
    line: f.line,
    isNative: f.presentationHint === "label",
  }));
}

export async function threadState(client: BaseDAPClient, threadId: string): Promise<string> {
  // DAP doesn't have a direct threadState, get from threads list
  const list = await client.threads();
  const thread = list.find((t) => t.id === threadId);
  return thread?.state || "unknown";
}

export async function suspend(client: BaseDAPClient, threadId?: string): Promise<void> {
  if (threadId) {
    const dapThreadId = client.toDAPThreadId(threadId);
    await client.sendDAPRequest("pause", { threadId: dapThreadId });
  } else {
    // Pause all threads - DAP requires a threadId, use the first one
    const list = await client.threads();
    if (list.length > 0 && list[0]) {
      const dapThreadId = client.toDAPThreadId(list[0].id);
      await client.sendDAPRequest("pause", { threadId: dapThreadId });
    }
  }
}

export async function resume(client: BaseDAPClient, threadId?: string): Promise<void> {
  // Some adapters (e.g. debugpy) defer the continue response until the
  // next stop or termination; sending it fire-and-forget avoids a spurious
  // timeout while the stopped event drives the actual flow.
  const sendContinue = (id: string): Promise<void> => {
    const dapThreadId = client.toDAPThreadId(id);
    return client.sendDAPRequest("continue", { threadId: dapThreadId }).then(
      () => undefined,
      () => undefined,
    );
  };
  if (threadId) {
    await sendContinue(threadId);
  } else {
    const list = await client.threads();
    for (const t of list) {
      await sendContinue(t.id);
    }
  }
}

export async function stepInto(client: BaseDAPClient, threadId: string): Promise<void> {
  const dapThreadId = client.toDAPThreadId(threadId);
  // Step responses may also be deferred by some adapters; the subsequent
  // stopped event is what the caller actually waits for.
  await client.sendDAPRequest("stepIn", { threadId: dapThreadId }).then(
    () => undefined,
    () => undefined,
  );
}

export async function stepOver(client: BaseDAPClient, threadId: string): Promise<void> {
  const dapThreadId = client.toDAPThreadId(threadId);
  await client.sendDAPRequest("next", { threadId: dapThreadId }).then(
    () => undefined,
    () => undefined,
  );
}

export async function stepOut(client: BaseDAPClient, threadId: string): Promise<void> {
  const dapThreadId = client.toDAPThreadId(threadId);
  await client.sendDAPRequest("stepOut", { threadId: dapThreadId }).then(
    () => undefined,
    () => undefined,
  );
}

export async function reverseContinue(client: BaseDAPClient, threadId: string): Promise<void> {
  const dapThreadId = client.toDAPThreadId(threadId);
  // Reverse step responses may be deferred as well; the subsequent stopped
  // event is what the caller actually waits for.
  await client.sendDAPRequest("reverseContinue", { threadId: dapThreadId }).then(
    () => undefined,
    () => undefined,
  );
}

export async function stepBack(client: BaseDAPClient, threadId: string): Promise<void> {
  const dapThreadId = client.toDAPThreadId(threadId);
  await client.sendDAPRequest("stepBack", { threadId: dapThreadId }).then(
    () => undefined,
    () => undefined,
  );
}