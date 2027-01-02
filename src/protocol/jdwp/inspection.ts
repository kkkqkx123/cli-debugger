/**
 * JDWP variable inspection: locals / fields / recursive expansion / field
 * mutation. Extracted from `JDWPClient`; each function only needs the shared
 * command runner, so the client keeps a thin delegating surface.
 */

import type { Variable } from "../../types/debug.js";
import type { ExpandedVariable } from "../extended.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { JDWPCommandExecutor } from "./vm.js";
import * as thread from "./thread.js";
import * as method from "./method.js";
import * as stackFrame from "./stack-frame.js";
import * as referenceType from "./reference-type.js";
import * as objectReference from "./object-reference.js";
import { isPrimitiveTag } from "./location.js";
import { jdwpSignatureToType } from "./type-map.js";
import type { CommandRunner } from "./extended.js";

export async function locals(
  run: CommandRunner,
  threadId: string,
  frameIndex: number,
): Promise<Variable[]> {
  return run(async (executor) => {
    // Check if thread is suspended before getting locals
    const { suspendStatus } = await thread.getThreadStatus(executor, threadId);
    if (suspendStatus === 0) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.ThreadNotSuspended,
        `Thread ${threadId} is not suspended. Use 'suspend' command first.`,
        { threadId },
      );
    }

    // Get frame count
    const frameCount = await thread.getThreadFrameCount(executor, threadId);
    if (frameIndex >= frameCount) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Invalid frame index: ${frameIndex}`,
        { threadId, frameIndex, frameCount },
      );
    }

    // Get frames
    const frames = await thread.getThreadFrames(
      executor,
      threadId,
      frameIndex,
      1,
    );
    if (frames.length === 0) {
      return [];
    }

    const firstFrame = frames[0];
    if (!firstFrame) {
      return [];
    }

    // Get variable table from method to get proper variable names
    const varTable = await method.getVariableTable(
      executor,
      firstFrame.location,
      firstFrame.method,
    );

    // Get frame values
    const slotCount = varTable.length > 0 ? varTable.length : 10;
    const rawVars = await stackFrame.getStackFrameValues(
      executor,
      threadId,
      firstFrame.frameID,
      slotCount,
    );

    // Map slot index to variable name from variable table
    const varMap = new Map<number, Variable>();
    for (const varInfo of varTable) {
      const rawVar = rawVars[varInfo.slot];
      if (rawVar) {
        varMap.set(varInfo.slot, {
          name: varInfo.name,
          type: varInfo.signature,
          value: rawVar.value,
          isPrimitive: rawVar.isPrimitive,
          isNull: rawVar.isNull,
        });
      }
    }

    // Include any variables not in the variable table (e.g., compiler-generated)
    for (let i = 0; i < rawVars.length; i++) {
      if (!varMap.has(i)) {
        const rawVar = rawVars[i];
        if (rawVar) {
          varMap.set(i, rawVar);
        }
      }
    }

    return Array.from(varMap.values());
  });
}

export async function fields(run: CommandRunner, objectId: string): Promise<Variable[]> {
  return run(async (executor) => {
    // Parse object ID (format: "tag:id")
    const parts = objectId.split(":");
    if (parts.length !== 2) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidObjectId,
        `Invalid object ID: ${objectId}`,
        { objectId, expectedFormat: "tag:id" },
      );
    }

    const refTypeID = parts[1];
    if (!refTypeID) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Invalid object ID: ${objectId}`,
        { objectId },
      );
    }

    // Get fields
    const fields = await referenceType.getFields(executor, refTypeID);
    if (fields.length === 0) {
      return [];
    }

    // Get field values
    const fieldIDs = fields.map((f) => f.fieldID);
    const { tags, values } = await referenceType.getValuesWithTags(
      executor,
      refTypeID,
      fieldIDs,
    );

    return fields.map((field, i) => {
      const tag = tags[i] ?? 0;
      const value = values[i];
      return {
        name: field.name,
        type: field.signature,
        value,
        isPrimitive: isPrimitiveTag(tag),
        isNull: value === null || value === undefined,
      };
    });
  });
}

async function expandVariableRecursive(
  executor: JDWPCommandExecutor,
  objectId: string,
  depth: number,
): Promise<ExpandedVariable[]> {
  const parts = objectId.split(":");
  if (parts.length !== 2) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidObjectId,
      `Invalid object ID: ${objectId}`,
      { objectId, expectedFormat: "tag:id" },
    );
  }

  const refTypeID = parts[1] ?? "";
  const fields = await referenceType.getFields(executor, refTypeID);
  if (fields.length === 0) {
    return [];
  }

  const fieldIDs = fields.map((f) => f.fieldID);
  const { tags, values } = await referenceType.getValuesWithTags(
    executor,
    refTypeID,
    fieldIDs,
  );

  const result: ExpandedVariable[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field === undefined) {
      continue;
    }
    const tag = tags[i] ?? 0;
    const value = values[i];
    const isPrimitive = isPrimitiveTag(tag);
    const isNull = value === null || value === undefined;

    const entry: ExpandedVariable = {
      name: field.name,
      type: jdwpSignatureToType(field.signature),
      value,
      isPrimitive,
      isNull,
    };

    // For non-primitive, non-null fields, attach objectId for further expansion
    if (!isPrimitive && !isNull) {
      const childObjectId = `${tag}:${value}`;
      entry.objectId = childObjectId;
      if (depth > 1) {
        entry.children = await expandVariableRecursive(executor, childObjectId, depth - 1);
      }
    }

    result.push(entry);
  }

  return result;
}

export async function expandVariable(
  run: CommandRunner,
  objectId: string,
  depth = 1,
): Promise<ExpandedVariable[]> {
  return run((executor) => expandVariableRecursive(executor, objectId, depth));
}

export async function setField(
  run: CommandRunner,
  objectId: string,
  fieldId: string,
  value: unknown,
): Promise<void> {
  return run(async (executor) => {
    // Parse object ID (format: "tag:id")
    const parts = objectId.split(":");
    if (parts.length !== 2) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidObjectId,
        `Invalid object ID: ${objectId}`,
        { objectId, expectedFormat: "tag:id" },
      );
    }

    const objectID = parts[1];
    if (!objectID) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Invalid object ID: ${objectId}`,
        { objectId },
      );
    }

    // Get object reference type to determine if static field
    const { refTypeID } = await objectReference.getReferenceType(
      executor,
      objectID,
    );

    // Check if field is static by getting field info
    const fields = await referenceType.getFields(executor, refTypeID);
    const targetField = fields.find((f) => f.fieldID === fieldId);

    if (!targetField) {
      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        `Field not found: ${fieldId}`,
        { objectId, fieldId },
      );
    }

    // Check if field is static (modifier bit 0x0008)
    const isStatic = (targetField.modifiers & 0x0008) !== 0;

    if (isStatic) {
      // For static fields, use ReferenceType.SetValues
      await referenceType.setStaticFieldValue(
        executor,
        refTypeID,
        fieldId,
        value,
      );
    } else {
      // For instance fields, use ObjectReference.SetValues
      await objectReference.setInstanceFieldValue(
        executor,
        objectID,
        fieldId,
        value,
      );
    }
  });
}
