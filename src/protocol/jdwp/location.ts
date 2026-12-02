/**
 * JDWP location parsing and tag helpers
 *
 * Pure helpers shared by breakpoint and stack inspection paths.
 */

import { APIError, ErrorType, ErrorCodes } from "../errors.js";

/** Parse "ClassName.methodName:lineNumber" into its parts */
export function parseLineLocation(location: string): {
  className: string;
  methodName: string;
  lineNumber: number;
} {
  const lastDot = location.lastIndexOf(".");
  const lastColon = location.lastIndexOf(":");

  if (lastDot === -1 || lastColon === -1 || lastColon <= lastDot) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Invalid location format: ${location}. Expected: ClassName.methodName:lineNumber`,
      { location, expectedFormat: "ClassName.methodName:lineNumber" },
    );
  }

  const className = location.substring(0, lastDot);
  const methodName = location.substring(lastDot + 1, lastColon);
  const lineNumber = parseInt(location.substring(lastColon + 1), 10);

  if (isNaN(lineNumber)) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Invalid line number: ${location.substring(lastColon + 1)}`,
      { location, lineNumber: location.substring(lastColon + 1) },
    );
  }

  return { className, methodName, lineNumber };
}

/** Parse "ClassName.methodName" for method breakpoints */
export function parseMethodLocation(location: string): {
  className: string;
  methodName: string;
} {
  const lastDot = location.lastIndexOf(".");

  if (lastDot === -1) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Invalid method location format: ${location}. Expected: ClassName.methodName`,
      { location, expectedFormat: "ClassName.methodName" },
    );
  }

  const className = location.substring(0, lastDot);
  const methodName = location.substring(lastDot + 1);

  if (!methodName || methodName.includes(":")) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Invalid method name in: ${location}`,
      { location, methodName },
    );
  }

  return { className, methodName };
}

/** Map a JDWP thread status code to a readable state */
export function getThreadStateString(state: number): string {
  switch (state) {
    case 1:
      return "zombie";
    case 2:
      return "running";
    case 3:
      return "sleeping";
    case 4:
      return "waiting-for-monitor";
    case 5:
      return "waiting";
    case 6:
      return "not-started";
    case 7:
      return "started";
    default:
      return `unknown(${state})`;
  }
}

/** Whether a JDWP value tag is a primitive */
export function isPrimitiveTag(tag: number): boolean {
  return (
    tag === 0x42 || // B - byte
    tag === 0x43 || // C - char
    tag === 0x44 || // D - double
    tag === 0x46 || // F - float
    tag === 0x49 || // I - int
    tag === 0x4a || // J - long
    tag === 0x53 || // S - short
    tag === 0x5a // Z - boolean
  );
}
