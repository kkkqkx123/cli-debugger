/**
 * JDWP thread-management and basic execution commands. Extracted from
 * `JDWPClient`; each function takes the shared command runner.
 */

import type { ThreadInfo, StackFrame } from "../../types/debug.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import * as vm from "./vm.js";
import * as thread from "./thread.js";
import { getThreadStateString } from "./location.js";
import * as event from "./event.js";
import { StepSize, StepKind, SuspendPolicy } from "./protocol/index.js";
import type { CommandRunner } from "./extended.js";

export async function threads(
  run: CommandRunner,
  options?: { keepSuspended?: boolean; autoSuspend?: boolean },
): Promise<ThreadInfo[]> {
  const keepSuspended = options?.keepSuspended ?? false;
  const autoSuspend = options?.autoSuspend ?? true;
  return run(async (executor) => {
    // Suspend VM to get consistent thread info (if autoSuspend is true)
    if (autoSuspend) {
      await vm.suspendVM(executor);
    }

    try {
      const threadIDs = await vm.getAllThreads(executor);
      const result: ThreadInfo[] = [];

      for (const threadID of threadIDs) {
        const name = await thread.getThreadName(executor, threadID);
        const { threadStatus, suspendStatus } = await thread.getThreadStatus(
          executor,
          threadID,
        );

        result.push({
          id: threadID,
          name,
          state: getThreadStateString(threadStatus),
          status: getThreadStateString(threadStatus),
          isSuspended: suspendStatus > 0,
          isDaemon: false,
          priority: 5,
          createdAt: new Date(),
        });
      }

      return result;
    } finally {
      // Resume VM only if we auto-suspended and not keeping suspended
      if (autoSuspend && !keepSuspended) {
        await vm.resumeVM(executor);
      }
    }
  });
}

export async function stack(
  run: CommandRunner,
  threadId: string,
  options?: { autoSuspend?: boolean },
): Promise<StackFrame[]> {
  const autoSuspend = options?.autoSuspend ?? false;
  return run(async (executor) => {
    // Check if thread is suspended before getting stack
    const { suspendStatus } = await thread.getThreadStatus(executor, threadId);
    const wasSuspended = suspendStatus > 0;

    if (!wasSuspended) {
      if (autoSuspend) {
        await thread.suspendThread(executor, threadId);
      } else {
        throw new APIError(
          ErrorType.InputError,
          ErrorCodes.ThreadNotSuspended,
          `Thread ${threadId} is not suspended. Use 'suspend' command first or set autoSuspend option.`,
          { threadId },
        );
      }
    }

    try {
      return thread.getThreadStack(executor, threadId);
    } finally {
      // Resume thread if we auto-suspended it
      if (!wasSuspended && autoSuspend) {
        await thread.resumeThread(executor, threadId);
      }
    }
  });
}

export async function threadState(run: CommandRunner, threadId: string): Promise<string> {
  return run((executor) => thread.getThreadState(executor, threadId));
}

export async function suspend(run: CommandRunner, threadId?: string): Promise<void> {
  return run(async (executor) => {
    if (threadId) {
      await thread.suspendThread(executor, threadId);
    } else {
      await vm.suspendVM(executor);
    }
  });
}

export async function resume(run: CommandRunner, threadId?: string): Promise<void> {
  return run(async (executor) => {
    if (threadId) {
      await thread.resumeThread(executor, threadId);
    } else {
      await vm.resumeVM(executor);
    }
  });
}

export async function step(
  run: CommandRunner,
  threadId: string,
  kind: (typeof StepKind)[keyof typeof StepKind],
  wait: (executor: vm.JDWPCommandExecutor) => Promise<unknown>,
): Promise<void> {
  return run(async (executor) => {
    const requestID = await event.setStepRequest(
      executor,
      threadId,
      StepSize.Line,
      kind,
      SuspendPolicy.All,
    );

    await vm.resumeVM(executor);

    // Wait for step event
    await wait(executor);

    // Clear event request
    await event.clearBreakpointRequest(executor, requestID);
  });
}
