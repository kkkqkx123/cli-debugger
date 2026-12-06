/**
 * DAP expression evaluation.
 */

import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { EvalOptions, EvalResult } from "../extended.js";
import type { BaseDAPClient } from "./client.js";

export async function evalExpression(
  client: BaseDAPClient,
  expression: string,
  threadId: string,
  frameIndex: number,
  _options?: EvalOptions,
): Promise<EvalResult> {
  const dapThreadId = client.toDAPThreadId(threadId);

  // Get the frame ID for evaluation context
  const stackResponse = await client.sendDAPRequest("stackTrace", {
    threadId: dapThreadId,
    startFrame: frameIndex,
    levels: 1,
  });
  const stackBody = stackResponse.body as { stackFrames?: Array<{ id: number }> } | undefined;
  if (!stackBody?.stackFrames || stackBody.stackFrames.length === 0 || !stackBody.stackFrames[0]) {
    throw new APIError(
      ErrorType.InternalError,
      ErrorCodes.NotImplemented,
      "No stack frame found for expression evaluation",
    );
  }

  const frameId = stackBody.stackFrames[0].id;
  const response = await client.sendDAPRequest("evaluate", {
    expression,
    frameId,
    context: "repl",
  });
  const body = response.body as
    | { result?: unknown; type?: string; presentationHint?: string }
    | undefined;
  return {
    value: body?.result ?? null,
    type: body?.type || "unknown",
  };
}