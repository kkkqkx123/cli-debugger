/**
 * Unit tests for the shared error model (src/protocol/errors.ts)
 */

import { describe, expect, it } from "vitest";
import {
  APIError,
  ErrorCodes,
  ErrorType,
  JDWPErrorCodes,
  commandError,
  connectionError,
  handleProtocolError,
  inputError,
  internalError,
  mapJDWPError,
  protocolError,
} from "../errors.js";

describe("APIError", () => {
  it("carries type, code, message and context", () => {
    const err = new APIError(ErrorType.ConnectionError, ErrorCodes.ConnectionFailed, "boom", {
      host: "127.0.0.1",
    });
    expect(err.type).toBe(ErrorType.ConnectionError);
    expect(err.numericCode).toBe(ErrorCodes.ConnectionFailed);
    expect(err.message).toBe("boom");
    expect(err.context).toEqual({ host: "127.0.0.1" });
    expect(err.name).toBe("APIError");
    expect(err instanceof Error).toBe(true);
  });

  it("preserves a cause error", () => {
    const cause = new Error("root cause");
    const err = new APIError(ErrorType.ProtocolError, ErrorCodes.DecodeError, "wrap", undefined, cause);
    expect(err.cause).toBe(cause);
  });

  it("toString renders type, code, message, context and cause", () => {
    const cause = new Error("root cause");
    const err = new APIError(ErrorType.InputError, ErrorCodes.InvalidInput, "bad input", { pid: 1 }, cause);
    const text = err.toString();
    expect(text).toContain("[input]");
    expect(text).toContain(`(debugger.invalid_input)`);
    expect(text).toContain("bad input");
    expect(text).toContain('"pid":1');
    expect(text).toContain("root cause");
  });

  it("toString omits empty context and missing cause", () => {
    const err = new APIError(ErrorType.CommandError, ErrorCodes.ResourceNotFound, "missing");
    expect(err.toString()).toBe(`[command] (debugger.resource_not_found) missing`);
  });

  it("toJSON serializes the full error shape", () => {
    const cause = new Error("root");
    const err = new APIError(ErrorType.InternalError, ErrorCodes.Timeout, "slow", { op: "read" }, cause);
    const json = err.toJSON();
    expect(json).toEqual({
      name: "APIError",
      type: "internal",
      numericCode: ErrorCodes.Timeout,
      code: "debugger.timeout",
      message: "slow",
      context: { op: "read" },
      cause: "root",
    });
  });

  it("toJSON omits the cause when absent", () => {
    const err = new APIError(ErrorType.ProtocolError, ErrorCodes.InvalidPacket, "bad packet");
    expect(err.toJSON()["cause"]).toBeUndefined();
  });
});

describe("error factory helpers", () => {
  it("connectionError builds a ConnectionError with cause", () => {
    const cause = new Error("ECONNREFUSED");
    const err = connectionError(ErrorCodes.ConnectionRefused, "refused", { port: 5005 }, cause);
    expect(err.type).toBe(ErrorType.ConnectionError);
    expect(err.numericCode).toBe(ErrorCodes.ConnectionRefused);
    expect(err.cause).toBe(cause);
    expect(err.context).toEqual({ port: 5005 });
  });

  it("protocolError / commandError / inputError / internalError set their types", () => {
    expect(protocolError(ErrorCodes.DecodeError, "x").type).toBe(ErrorType.ProtocolError);
    expect(commandError(ErrorCodes.ResourceNotFound, "x").type).toBe(ErrorType.CommandError);
    expect(inputError(ErrorCodes.InvalidInput, "x").type).toBe(ErrorType.InputError);
    expect(internalError(ErrorCodes.NotImplemented, "x").type).toBe(ErrorType.InternalError);
  });
});

describe("mapJDWPError", () => {
  it("maps thread errors to InvalidThreadId/InputError", () => {
    expect(mapJDWPError(JDWPErrorCodes.INVALID_THREAD)).toEqual({
      code: ErrorCodes.InvalidThreadId,
      type: ErrorType.InputError,
    });
    expect(mapJDWPError(JDWPErrorCodes.INVALID_THREAD_GROUP).code).toBe(ErrorCodes.InvalidThreadId);
  });

  it("maps THREAD_NOT_SUSPENDED to the dedicated input code", () => {
    expect(mapJDWPError(JDWPErrorCodes.THREAD_NOT_SUSPENDED)).toEqual({
      code: ErrorCodes.ThreadNotSuspended,
      type: ErrorType.InputError,
    });
  });

  it("maps object and class errors", () => {
    expect(mapJDWPError(JDWPErrorCodes.INVALID_OBJECT)).toEqual({
      code: ErrorCodes.InvalidObjectId,
      type: ErrorType.InputError,
    });
    expect(mapJDWPError(JDWPErrorCodes.INVALID_CLASS).code).toBe(ErrorCodes.ResourceNotFound);
    expect(mapJDWPError(JDWPErrorCodes.CLASS_NOT_PREPARED).code).toBe(ErrorCodes.ResourceNotFound);
    expect(mapJDWPError(JDWPErrorCodes.CLASS_NOT_PREPARED).type).toBe(ErrorType.CommandError);
  });

  it("maps VM_DEAD to ConnectionClosed/ConnectionError", () => {
    expect(mapJDWPError(JDWPErrorCodes.VM_DEAD)).toEqual({
      code: ErrorCodes.ConnectionClosed,
      type: ErrorType.ConnectionError,
    });
  });

  it("maps OUT_OF_MEMORY and NOT_IMPLEMENTED to InternalError", () => {
    expect(mapJDWPError(JDWPErrorCodes.OUT_OF_MEMORY)).toEqual({
      code: ErrorCodes.InternalError,
      type: ErrorType.InternalError,
    });
    expect(mapJDWPError(JDWPErrorCodes.NOT_IMPLEMENTED).type).toBe(ErrorType.InternalError);
    expect(mapJDWPError(JDWPErrorCodes.INTERNAL).type).toBe(ErrorType.InternalError);
  });

  it("maps NOT_FOUND through the INVALID_SLOT branch (both share code 35)", () => {
    // JDWPErrorCodes.NOT_FOUND and INVALID_SLOT are both 35, so the switch
    // hits the INVALID_SLOT case first and yields an InvalidInput mapping.
    expect(mapJDWPError(JDWPErrorCodes.NOT_FOUND)).toEqual({
      code: ErrorCodes.InvalidInput,
      type: ErrorType.InputError,
    });
  });

  it("maps ALREADY_INVOKING to a protocol error", () => {
    expect(mapJDWPError(JDWPErrorCodes.ALREADY_INVOKING)).toEqual({
      code: ErrorCodes.ProtocolError,
      type: ErrorType.ProtocolError,
    });
  });

  it("maps assorted input errors to InvalidInput", () => {
    for (const jdwp of [
      JDWPErrorCodes.INVALID_PRIORITY,
      JDWPErrorCodes.THREAD_SUSPENDED,
      JDWPErrorCodes.INVALID_METHODID,
      JDWPErrorCodes.INVALID_FIELDID,
      JDWPErrorCodes.INVALID_FRAMEID,
      JDWPErrorCodes.INVALID_LOCATION,
      JDWPErrorCodes.INVALID_SLOT,
      JDWPErrorCodes.INVALID_TAG,
      JDWPErrorCodes.INVALID_INDEX,
      JDWPErrorCodes.INVALID_LINE,
      JDWPErrorCodes.INVALID_VARIABLE,
      JDWPErrorCodes.TYPE_MISMATCH,
      JDWPErrorCodes.INVALID_MONITOR,
      JDWPErrorCodes.ILLEGAL_ARGUMENT,
      JDWPErrorCodes.INVALID_COUNT,
    ]) {
      const mapped = mapJDWPError(jdwp);
      expect(mapped).toEqual({ code: ErrorCodes.InvalidInput, type: ErrorType.InputError });
    }
  });

  it("falls back to ProtocolError for unknown codes", () => {
    expect(mapJDWPError(9999)).toEqual({
      code: ErrorCodes.ProtocolError,
      type: ErrorType.ProtocolError,
    });
  });
});

describe("handleProtocolError", () => {
  it("throws an APIError carrying the mapped code and jdwp context", () => {
    expect(() =>
      handleProtocolError("threads", { errorCode: JDWPErrorCodes.VM_DEAD, message: "VM died" }, { host: "h" }),
    ).toThrow(APIError);
    try {
      handleProtocolError("threads", { errorCode: JDWPErrorCodes.VM_DEAD, message: "VM died" }, { host: "h" });
      expect.unreachable();
    } catch (err) {
      const apiErr = err as APIError;
      expect(apiErr.type).toBe(ErrorType.ConnectionError);
      expect(apiErr.numericCode).toBe(ErrorCodes.ConnectionClosed);
      expect(apiErr.message).toBe("threads failed: VM died");
      expect(apiErr.context).toEqual({ host: "h", jdwpErrorCode: JDWPErrorCodes.VM_DEAD });
    }
  });

  it("maps unknown codes to a generic protocol error", () => {
    try {
      handleProtocolError("eval", { errorCode: 4242, message: "???" });
      expect.unreachable();
    } catch (err) {
      const apiErr = err as APIError;
      expect(apiErr.type).toBe(ErrorType.ProtocolError);
      expect(apiErr.context).toEqual({ jdwpErrorCode: 4242 });
    }
  });
});
