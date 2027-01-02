/**
 * JDWP extended capabilities: expression evaluation and rich metadata.
 *
 * These were previously methods on `JDWPClient`. They depend only on a
 * command runner (which mirrors `JDWPClient.executeCommand`) and are therefore
 * kept as free functions so the client stays a thin protocol facade.
 */

import type {
  EvalOptions,
  EvalResult,
  TypeInfo,
  SymbolInfo,
  TargetMetadata,
  ThreadBatchInfo,
  FieldInfo,
} from "../extended.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import * as vm from "./vm.js";
import * as referenceType from "./reference-type.js";
import * as method from "./method.js";
import * as thread from "./thread.js";
import * as stackFrame from "./stack-frame.js";
import * as objectReference from "./object-reference.js";
import { jdwpSignatureToType } from "./type-map.js";

/** Mirrors `JDWPClient.executeCommand`. */
export type CommandRunner = <T>(
  fn: (executor: vm.JDWPCommandExecutor) => Promise<T>,
) => Promise<T>;

interface FrameRef {
  frameID: string;
  location: string;
  method: string;
}

/**
 * Evaluate a simple variable name by looking up in the current frame's locals.
 */
async function evalVariable(
  executor: vm.JDWPCommandExecutor,
  threadId: string,
  frame: FrameRef,
  variableName: string,
): Promise<EvalResult> {
  // Try to get variable table for proper names
  try {
    const varTable = await method.getVariableTable(executor, frame.location, frame.method);

    // Find the variable by name
    const varInfo = varTable.find((v) => v.name === variableName);
    if (varInfo) {
      const rawVars = await stackFrame.getStackFrameValues(executor, threadId, frame.frameID, 10);
      const rawVar = rawVars[varInfo.slot];
      if (rawVar) {
        return {
          value: rawVar.value,
          type: jdwpSignatureToType(rawVar.type),
          error: undefined,
        };
      }
    }
  } catch {
    // Fall through to generic approach
  }

  // Fallback: get all frame values and find by name index
  const rawVars = await stackFrame.getStackFrameValues(executor, threadId, frame.frameID, 20);
  for (const v of rawVars) {
    if (v.name === variableName || v.name === `var_0`) {
      return {
        value: v.value,
        type: jdwpSignatureToType(v.type),
        error: undefined,
      };
    }
  }

  throw new APIError(
    ErrorType.CommandError,
    ErrorCodes.ResourceNotFound,
    `Variable '${variableName}' not found in current frame`,
    { threadId, variableName },
  );
}

/**
 * Evaluate a field access expression like "this.fieldName" or "object.fieldName".
 */
async function evalFieldAccess(
  executor: vm.JDWPCommandExecutor,
  threadId: string,
  frame: FrameRef,
  expression: string,
): Promise<EvalResult> {
  const parts = expression.split(".");
  const objectExpr = parts[0];
  const fieldName = parts.slice(1).join(".");

  // Get "this" object from the frame
  const { objectID } = await stackFrame.getThisObject(executor, threadId, frame.frameID);
  if (!objectID) {
    throw new APIError(
      ErrorType.CommandError,
      ErrorCodes.ResourceNotFound,
      "Cannot evaluate field access without 'this' reference",
      { expression },
    );
  }

  // Get the reference type of the object
  const { refTypeID } = await objectReference.getReferenceType(executor, objectID);

  // Get fields of the class
  const fields = await referenceType.getFields(executor, refTypeID);
  const targetField = fields.find((f) => f.name === fieldName);

  if (!targetField) {
    throw new APIError(
      ErrorType.CommandError,
      ErrorCodes.ResourceNotFound,
      `Field '${fieldName}' not found`,
      { expression, objectExpr, fieldName },
    );
  }

  // Get field value
  const values = await objectReference.getInstanceFieldValues(executor, objectID, [targetField.fieldID]);
  const value = values[0];

  return {
    value,
    type: jdwpSignatureToType(targetField.signature),
    error: undefined,
  };
}

/**
 * Evaluate a method call expression.
 */
async function evalMethodCall(
  executor: vm.JDWPCommandExecutor,
  threadId: string,
  frame: FrameRef,
  expression: string,
): Promise<EvalResult> {
  // Parse method call: methodName(args) or object.methodName(args)
  const parenIndex = expression.indexOf("(");
  const methodCallEnd = expression.lastIndexOf(")");

  if (parenIndex === -1 || methodCallEnd === -1) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Invalid method call expression: ${expression}`,
      { expression },
    );
  }

  const methodNamePortion = expression.substring(0, parenIndex).trim();
  const argsStr = expression.substring(parenIndex + 1, methodCallEnd).trim();
  const args = argsStr ? argsStr.split(",").map((a) => a.trim()) : [];

  // Get "this" object
  const { objectID } = await stackFrame.getThisObject(executor, threadId, frame.frameID);
  if (!objectID) {
    throw new APIError(
      ErrorType.CommandError,
      ErrorCodes.ResourceNotFound,
      "Cannot evaluate method call without 'this' reference",
      { expression },
    );
  }

  // Get the reference type and find the method
  const { refTypeID } = await objectReference.getReferenceType(executor, objectID);
  const methods = await referenceType.getMethods(executor, refTypeID);

  const targetMethod = methods.find((m) => m.name === methodNamePortion);
  if (!targetMethod) {
    throw new APIError(
      ErrorType.CommandError,
      ErrorCodes.ResourceNotFound,
      `Method '${methodNamePortion}' not found`,
      { expression, methodName: methodNamePortion },
    );
  }

  // Invoke the method
  const { returnValue, exception } = await objectReference.invokeInstanceMethod(
    executor,
    objectID,
    threadId,
    targetMethod.methodID,
    args,
    0, // default invoke options
  );

  if (exception) {
    return {
      value: undefined,
      type: "object",
      error: `Method threw exception: ${exception}`,
    };
  }

  return {
    value: returnValue,
    type: typeof returnValue === "string" ? "string" : typeof returnValue,
    error: undefined,
  };
}

export async function evalExpression(
  run: CommandRunner,
  expression: string,
  threadId: string,
  frameIndex: number,
  _options?: EvalOptions,
): Promise<EvalResult> {
  return run(async (executor) => {
    // Check if thread is suspended
    const { suspendStatus } = await thread.getThreadStatus(executor, threadId);
    if (suspendStatus === 0) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.ThreadNotSuspended,
        `Thread ${threadId} is not suspended. Suspend the thread before evaluation.`,
        { threadId },
      );
    }

    // Get frame count and frames
    const frameCount = await thread.getThreadFrameCount(executor, threadId);
    if (frameIndex >= frameCount) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Invalid frame index: ${frameIndex}`,
        { threadId, frameIndex, frameCount },
      );
    }

    const frames = await thread.getThreadFrames(executor, threadId, frameIndex, 1);
    if (frames.length === 0 || !frames[0]) {
      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        "No stack frame found",
        { threadId, frameIndex },
      );
    }

    const firstFrame = frames[0];

    // Check if expression contains parentheses (method call)
    if (expression.includes("(")) {
      return evalMethodCall(executor, threadId, firstFrame, expression);
    }

    // Check if expression contains dot (field access)
    if (expression.includes(".")) {
      return evalFieldAccess(executor, threadId, firstFrame, expression);
    }

    // Simple variable lookup in locals
    return evalVariable(executor, threadId, firstFrame, expression);
  });
}

export async function getTypeInfo(
  run: CommandRunner,
  typeName: string,
  includeFields?: boolean,
  _includeTemplateArgs?: boolean,
): Promise<TypeInfo> {
  return run(async (executor) => {
    // Convert type name to JDWP signature format if needed
    const signature = typeName.startsWith("L") && typeName.endsWith(";")
      ? typeName
      : `L${typeName.replace(/\./g, "/")};`;

    // Find class by signature
    const classInfo = await vm.classByName(executor, signature);
    if (!classInfo) {
      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        `Type '${typeName}' not found`,
        { typeName },
      );
    }

    // Get class signature for human-readable name
    const classSignature = await referenceType.getSignature(executor, classInfo.refID);
    const readableName = classSignature
      ? classSignature.replace(/^L|;$/g, "").replace(/\//g, ".")
      : typeName;

    // Get fields for enum detection (always, even without includeFields)
    const rawFields = await referenceType.getFields(executor, classInfo.refID);

    // Detect enum type: Java compiler adds a synthetic $VALUES field to enum classes
    const isEnumeration = rawFields.some(f => f.name === "$VALUES" || f.name === "ENUM$VALUES");

    // Get fields for display if requested
    let fields: FieldInfo[] = [];
    if (includeFields) {
      fields = rawFields.map((f) => ({
        name: f.name,
        typeName: jdwpSignatureToType(f.signature),
        offset: 0,
        byteSize: 0,
        isStatic: (f.modifiers & 0x0008) !== 0,
      }));
    }

    return {
      name: readableName,
      byteSize: 0, // JDWP doesn't provide byte size directly
      isPointer: false,
      isArray: signature.startsWith("["),
      isStruct: false,
      isClass: !signature.startsWith("["),
      isUnion: false,
      isEnumeration,
      numTemplateArgs: 0,
      templateArgs: [],
      fields,
      baseClasses: [], // JDWP provides interfaces but not base classes through simple API
      enumValues: isEnumeration
        ? rawFields
            .filter(f => (f.modifiers & 0x0019) === 0x0019) // ACC_STATIC | ACC_FINAL | ACC_PUBLIC = enum constants
            .map(f => ({ name: f.name, value: BigInt(0) }))
        : [],
    };
  });
}

export async function getSymbol(
  run: CommandRunner,
  threadId: string,
  frameIndex: number,
  symbolName?: string,
  fuzzyMatch?: boolean,
): Promise<SymbolInfo> {
  return run(async (executor) => {
    // Get the current frame's class context
    const frames = await thread.getThreadFrames(executor, threadId, frameIndex, 1);
    const frame = frames[0];
    if (frame === undefined) {
      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        "No stack frame found",
        { threadId, frameIndex },
      );
    }

    // Get all loaded classes for fuzzy matching
    const allClasses = await vm.getAllClasses(executor);

    if (symbolName) {
      // Search for a specific class/symbol
      const targetSignature = symbolName.startsWith("L")
        ? symbolName
        : `L${symbolName.replace(/\./g, "/")};`;

      // Try to find the class
      const classInfo = await vm.classByName(executor, targetSignature);
      if (classInfo) {
        const signature = await referenceType.getSignature(executor, classInfo.refID);
        const readableName = signature
          ? signature.replace(/^L|;$/g, "").replace(/\//g, ".")
          : symbolName;

        return {
          name: readableName,
          type: "code",
          address: parseInt(classInfo.refID, 16) || 0,
          size: 0,
          module: "java",
        };
      }

      // Fuzzy match if enabled
      if (fuzzyMatch) {
        for (const cls of allClasses) {
          try {
            const sig = await referenceType.getSignature(executor, cls.refID);
            if (sig && sig.toLowerCase().includes(targetSignature.toLowerCase())) {
              const readableName = sig.replace(/^L|;$/g, "").replace(/\//g, ".");
              return {
                name: readableName,
                type: "code",
                address: parseInt(cls.refID, 16) || 0,
                size: 0,
                module: "java",
              };
            }
          } catch {
            continue;
          }
        }
      }

      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        `Symbol '${symbolName}' not found`,
        { symbolName },
      );
    }

    // No symbol name: return info about the current class
    try {
      const signatures = await referenceType.getSignature(executor, frame.location);
      const readableName = signatures
        ? signatures.replace(/^L|;$/g, "").replace(/\//g, ".")
        : `class_${frame.location}`;

      return {
        name: readableName,
        type: "code",
        address: parseInt(frame.location, 16) || 0,
        size: 0,
        module: "java",
      };
    } catch {
      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        "Could not resolve symbol for current frame",
        { threadId, frameIndex },
      );
    }
  });
}

export async function getTargetMetadata(
  run: CommandRunner,
): Promise<TargetMetadata> {
  return run(async (executor) => {
    // Get JVM version info for runtime details
    let runtimeVersion = "java";
    try {
      const versionInfo = await vm.getVersion(executor);
      runtimeVersion = versionInfo.runtimeVersion;
    } catch {
      // use default
    }

    // Count loaded classes
    let numClasses = 0;
    try {
      const allClasses = await vm.getAllClasses(executor);
      numClasses = allClasses.length;
    } catch {
      // use default
    }

    // Get class paths for module-like info
    let classpathCount = 0;
    try {
      const classPaths = await vm.getClassPaths(executor);
      classpathCount = classPaths.classpath.length + classPaths.bootClasspath.length;
    } catch {
      // use default
    }

    return {
      executable: runtimeVersion,
      triple: `java-${process.arch}`,
      numModules: classpathCount,
      numSections: numClasses,
      numSymbols: numClasses,
    };
  });
}

export async function getThreadBatchInfo(
  run: CommandRunner,
  threadId: string,
): Promise<ThreadBatchInfo> {
  return run(async (executor) => {
    const frameCount = await thread.getThreadFrameCount(executor, threadId);
    if (frameCount === 0) {
      return {
        threadId,
        functions: [],
        files: [],
        lines: [],
        addresses: [],
        modules: [],
      };
    }

    const frames = await thread.getThreadFrames(executor, threadId, 0, frameCount);
    const functions: string[] = [];
    const files: string[] = [];
    const lines: number[] = [];
    const addresses: bigint[] = [];
    const modules: string[] = ["java"];

    for (const frame of frames) {
      // Resolve method name from methodID
      let methodName = frame.method;
      try {
        const sig = await referenceType.getSignature(executor, frame.location);
        const className = sig ? sig.replace(/^L|;$/g, "").replace(/\//g, ".") : frame.location;
        methodName = `${className}.${frame.method}`;
      } catch {
        // Use raw method ID as fallback
      }
      functions.push(methodName);

      // Resolve source file and line from location
      try {
        const sig = await referenceType.getSignature(executor, frame.location);
        const sourcePath = sig ? sig.replace(/^L|;$/g, "").replace(/\//g, "/") + ".java" : "unknown";
        files.push(sourcePath);
      } catch {
        files.push("unknown");
      }

      lines.push(0); // Line number not directly available from frame info
      addresses.push(BigInt(0));
    }

    return {
      threadId,
      functions,
      files,
      lines,
      addresses,
      modules,
    };
  });
}
