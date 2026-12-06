/**
 * DAP variable inspection: locals/fields/setField and recursive expansion.
 */

import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { Variable } from "../../types/debug.js";
import type { ExpandedVariable } from "../extended.js";
import type { BaseDAPClient } from "./client.js";

export async function locals(
  client: BaseDAPClient,
  threadId: string,
  frameIndex: number,
): Promise<Variable[]> {
  const dapThreadId = client.toDAPThreadId(threadId);

  // Step 1: Get stack trace to find frame IDs
  const stackResponse = await client.sendDAPRequest("stackTrace", {
    threadId: dapThreadId,
    startFrame: frameIndex,
    levels: 1,
  });
  const stackBody = stackResponse.body as { stackFrames?: Array<{ id: number }> } | undefined;
  if (!stackBody?.stackFrames || stackBody.stackFrames.length === 0 || !stackBody.stackFrames[0]) {
    return [];
  }

  const frameId = stackBody.stackFrames[0].id;

  // Step 2: Get scopes for the frame
  const scopesResponse = await client.sendDAPRequest("scopes", { frameId });
  const scopesBody = scopesResponse.body as
    | { scopes?: Array<{ variablesReference: number; name: string }> }
    | undefined;
  if (!scopesBody?.scopes) {
    return [];
  }

  // Step 3: Get variables from the locals scope. Adapters name it
  // differently ("Local", "Locals"), so match case-insensitively by
  // prefix instead of relying on array order.
  const localScope =
    scopesBody.scopes.find((s) => s.name.toLowerCase().startsWith("local")) ??
    scopesBody.scopes[0];
  if (!localScope || localScope.variablesReference === 0) {
    return [];
  }

  const variablesResponse = await client.sendDAPRequest("variables", {
    variablesReference: localScope.variablesReference,
  });
  const variablesBody = variablesResponse.body as
    | { variables?: Array<{ name: string; value: string; type: string; variablesReference: number }> }
    | undefined;
  if (!variablesBody?.variables) {
    return [];
  }

  return variablesBody.variables.map((v) => ({
    name: v.name,
    type: v.type || typeof v.value,
    value: client.parseVariableValue(v.value, v.type, v.variablesReference),
    isPrimitive: v.variablesReference === 0,
    isNull: v.value === "null" || v.value === "undefined",
  }));
}

export async function fields(client: BaseDAPClient, objectId: string): Promise<Variable[]> {
  const variablesReference = parseInt(objectId, 10);
  if (isNaN(variablesReference) || variablesReference === 0) {
    return [];
  }

  const response = await client.sendDAPRequest("variables", {
    variablesReference,
  });
  const body = response.body as
    | { variables?: Array<{ name: string; value: string; type: string; variablesReference: number }> }
    | undefined;
  if (!body?.variables) {
    return [];
  }

  return body.variables.map((v) => ({
    name: v.name,
    type: v.type || typeof v.value,
    value: client.parseVariableValue(v.value, v.type, v.variablesReference),
    isPrimitive: v.variablesReference === 0,
    isNull: v.value === "null" || v.value === "undefined",
  }));
}

export async function setField(
  client: BaseDAPClient,
  objectId: string,
  fieldId: string,
  value: unknown,
): Promise<void> {
  // Try DAP setVariable if the adapter supports it
  const variablesReference = parseInt(objectId, 10);
  if (!isNaN(variablesReference) && variablesReference > 0) {
    await client.sendDAPRequest("setVariable", {
      variablesReference,
      name: fieldId,
      value: String(value),
    });
    return;
  }
  throw new APIError(
    ErrorType.InternalError,
    ErrorCodes.NotImplemented,
    "DAP setVariable requires a valid variablesReference",
  );
}

/**
 * Recursively expand variable fields using DAP VariablesReference chain.
 * @param objectId - DAP variablesReference (as string)
 * @param depth - Recursion depth (default: 1)
 * @param maxChildren - Maximum children to fetch at each level (default: 50)
 * @returns Array of ExpandedVariable with nested children
 */
export async function expandVariable(
  client: BaseDAPClient,
  objectId: string,
  depth: number = 1,
  maxChildren: number = 50,
): Promise<ExpandedVariable[]> {
  const ref = parseInt(objectId, 10);
  if (isNaN(ref) || ref <= 0) {
    return [];
  }

  const response = await client.sendDAPRequest("variables", {
    variablesReference: ref,
    count: maxChildren,
  });
  const body = response.body as
    | { variables?: Array<{ name: string; value: string; type?: string; variablesReference?: number }> }
    | undefined;
  if (!body?.variables || !Array.isArray(body.variables)) {
    return [];
  }

  const result: ExpandedVariable[] = [];
  for (const v of body.variables) {
    const entry: ExpandedVariable = {
      name: v.name,
      type: v.type ?? typeof v.value,
      value: v.value,
      isPrimitive: !v.variablesReference || v.variablesReference <= 0,
      isNull: v.value === "null" || v.value === "undefined" || v.value === null,
    };

    if (!entry.isPrimitive && depth > 1) {
      entry.objectId = String(v.variablesReference);
      entry.children = await expandVariable(
        client,
        String(v.variablesReference),
        depth - 1,
        maxChildren,
      );
    }

    result.push(entry);
  }

  return result;
}