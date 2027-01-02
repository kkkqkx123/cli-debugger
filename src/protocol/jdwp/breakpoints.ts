/**
 * JDWP breakpoint subsystem
 *
 * Owns breakpoint bookkeeping (ids, request ids, creation params) and the
 * JDWP event requests that create, enable, disable and clear breakpoints.
 * Extracted from the monolithic JDWPClient so breakpoint concerns stay
 * isolated; the client delegates to this manager and supplies the shared
 * command executor.
 */

import type { BreakpointInfo } from "../../types/debug.js";
import type { ExtendedBreakpointInfo } from "../extended.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import { type InternalBreakpointInfo, SuspendPolicy, EventType } from "./protocol/index.js";
import * as vm from "./vm.js";
import * as referenceType from "./reference-type.js";
import * as method from "./method.js";
import * as event from "./event.js";
import { parseLineLocation, parseMethodLocation } from "./location.js";

/** Minimal capabilities the breakpoint manager needs from the JDWP client */
export interface JDWPBreakpointDeps {
  executeCommand<T>(fn: (executor: vm.JDWPCommandExecutor) => Promise<T>): Promise<T>;
  isConnected(): boolean;
}

/** Breakpoint bookkeeping and JDWP event request management */
export class JDWPBreakpoints {
  private breakpointMap: Map<string, InternalBreakpointInfo> = new Map();
  /** Stores breakpoint creation parameters for enable/disable via remove+recreate */
  private breakpointParams: Map<string, { type: string; location: string; condition?: string; params: Record<string, unknown> }> = new Map();

  constructor(private readonly deps: JDWPBreakpointDeps) {}

  async setBreakpoint(
    location: string,
    condition?: string,
    type?: 'line' | 'method-entry' | 'method-exit' | 'exception' | 'field-access' | 'field-modify' | 'class-load' | 'class-unload' | 'thread-start' | 'thread-death',
    hitCount?: number,
  ): Promise<string> {
    const breakpointType = type ?? 'line';

    // Handle method entry/exit breakpoints
    if (breakpointType === 'method-entry' || breakpointType === 'method-exit') {
      return this.setMethodBreakpoint(location, breakpointType, condition);
    }

    // Handle exception breakpoints
    if (breakpointType === 'exception') {
      return this.setExceptionBreakpoint(location, condition);
    }

    // Handle field breakpoints
    if (breakpointType === 'field-access' || breakpointType === 'field-modify') {
      return this.setFieldBreakpoint(location, breakpointType);
    }

    // Handle class load/unload breakpoints
    if (breakpointType === 'class-load' || breakpointType === 'class-unload') {
      return this.setClassBreakpoint(location, breakpointType);
    }

    // Handle thread start/death breakpoints
    if (breakpointType === 'thread-start' || breakpointType === 'thread-death') {
      return this.setThreadBreakpoint(location, breakpointType);
    }

    // Handle line breakpoints (existing logic)
    return this.setLineBreakpoint(location, condition, hitCount);
  }

  private async setLineBreakpoint(
    location: string,
    condition?: string,
    hitCount?: number,
  ): Promise<string> {
    return this.deps.executeCommand(async (executor) => {
      const { className, methodName, lineNumber } = parseLineLocation(location);

      // Find class
      const classInfo = await vm.classByName(executor, className);
      if (!classInfo) {
        throw new APIError(
          ErrorType.CommandError,
          ErrorCodes.ResourceNotFound,
          `Class not found: ${className}`,
          { className, location },
        );
      }

      // Get methods
      const methods = await referenceType.getMethods(executor, classInfo.refID);
      const targetMethod = methods.find((m) => m.name === methodName);
      if (!targetMethod) {
        throw new APIError(
          ErrorType.CommandError,
          ErrorCodes.ResourceNotFound,
          `Method not found: ${methodName}`,
          { className, methodName, location },
        );
      }

      // Get line table
      const lineTable = await method.getLineTable(
        executor,
        classInfo.refID,
        targetMethod.methodID,
      );

      const lineLocation = lineTable.find(
        (loc) => loc.lineNumber === lineNumber,
      );
      if (!lineLocation) {
        throw new APIError(
          ErrorType.CommandError,
          ErrorCodes.ResourceNotFound,
          `Line number not found: ${lineNumber}`,
          { className, methodName, lineNumber, location },
        );
      }

      // Set breakpoint request
      const requestID = await event.setBreakpointRequest(
        executor,
        classInfo.refID,
        targetMethod.methodID,
        lineLocation.lineCodeIndex,
        SuspendPolicy.EventThread,
        hitCount,
        condition,
      );

      // Generate breakpoint ID
      const bpID = `bp_${this.breakpointMap.size + 1}`;
      this.breakpointMap.set(bpID, {
        id: bpID,
        requestID,
        location,
        enabled: true,
        hitCount: 0,
      });
      this.breakpointParams.set(bpID, {
        type: "line",
        location,
        params: { classInfo: { refID: classInfo.refID }, targetMethod: { methodID: targetMethod.methodID }, lineLocation: { lineCodeIndex: lineLocation.lineCodeIndex }, condition: condition ?? null },
      });

      return bpID;
    });
  }

  private async setMethodBreakpoint(location: string, type: 'method-entry' | 'method-exit', _condition?: string): Promise<string> {
    return this.deps.executeCommand(async (executor) => {
      const { className, methodName } = parseMethodLocation(location);

      // Find class
      const classInfo = await vm.classByName(executor, className);
      if (!classInfo) {
        throw new APIError(
          ErrorType.CommandError,
          ErrorCodes.ResourceNotFound,
          `Class not found: ${className}`,
          { className, location },
        );
      }

      // Get methods
      const methods = await referenceType.getMethods(executor, classInfo.refID);
      const targetMethod = methods.find((m) => m.name === methodName);
      if (!targetMethod) {
        throw new APIError(
          ErrorType.CommandError,
          ErrorCodes.ResourceNotFound,
          `Method not found: ${methodName}`,
          { className, methodName, location },
        );
      }

      // Set method entry/exit request
      const eventType = type === 'method-entry' ? EventType.MethodEntry : EventType.MethodExit;
      const requestID = await event.setMethodRequest(
        executor,
        eventType,
        classInfo.refID,
        targetMethod.methodID,
        SuspendPolicy.EventThread,
      );

      // Generate breakpoint ID
      const bpID = `bp_${this.breakpointMap.size + 1}`;
      this.breakpointMap.set(bpID, {
        id: bpID,
        requestID,
        location,
        enabled: true,
        hitCount: 0,
      });
      this.breakpointParams.set(bpID, {
        type,
        location,
        params: { classInfo: { refID: classInfo.refID }, targetMethod: { methodID: targetMethod.methodID } },
      });

      return bpID;
    });
  }

  private async setExceptionBreakpoint(
    exceptionClassName: string,
    _condition?: string,
  ): Promise<string> {
    return this.deps.executeCommand(async (executor) => {
      // Handle '*' as all exceptions (null referenceTypeID)
      let exceptionRefTypeID: string | null = null;

      if (exceptionClassName !== '*') {
        // Find exception class by name
        const classInfo = await vm.classByName(executor, exceptionClassName);
        if (!classInfo) {
          throw new APIError(
            ErrorType.CommandError,
            ErrorCodes.ResourceNotFound,
            `Exception class not found: ${exceptionClassName}`,
            { exceptionClassName },
          );
        }
        exceptionRefTypeID = classInfo.refID;
      }

      // Set exception request (caught and uncaught)
      const requestID = await event.setExceptionRequest(
        executor,
        exceptionRefTypeID,
        true,  // caught
        true,  // uncaught
        SuspendPolicy.All,
      );

      const bpID = `bp_${this.breakpointMap.size + 1}`;
      this.breakpointMap.set(bpID, {
        id: bpID,
        requestID,
        location: exceptionClassName,
        enabled: true,
        hitCount: 0,
      });
      this.breakpointParams.set(bpID, {
        type: "exception",
        location: exceptionClassName,
        params: { exceptionRefTypeID },
      });

      return bpID;
    });
  }

  private async setFieldBreakpoint(
    fieldLocation: string,
    type: 'field-access' | 'field-modify',
  ): Promise<string> {
    return this.deps.executeCommand(async (executor) => {
      // Parse field location format: "ClassName.fieldName"
      const lastDot = fieldLocation.lastIndexOf('.');
      if (lastDot === -1) {
        throw new APIError(
          ErrorType.InputError,
          ErrorCodes.InvalidInput,
          `Invalid field location format: ${fieldLocation}. Expected: ClassName.fieldName`,
          { fieldLocation, expectedFormat: "ClassName.fieldName" },
        );
      }

      const className = fieldLocation.substring(0, lastDot);
      const fieldName = fieldLocation.substring(lastDot + 1);

      // Find class
      const classInfo = await vm.classByName(executor, className);
      if (!classInfo) {
        throw new APIError(
          ErrorType.CommandError,
          ErrorCodes.ResourceNotFound,
          `Class not found: ${className}`,
          { className, fieldLocation },
        );
      }

      // Get fields
      const fields = await referenceType.getFields(executor, classInfo.refID);
      const targetField = fields.find((f) => f.name === fieldName);
      if (!targetField) {
        throw new APIError(
          ErrorType.CommandError,
          ErrorCodes.ResourceNotFound,
          `Field not found: ${fieldName}`,
          { className, fieldName, fieldLocation },
        );
      }

      // Set field request
      const eventType = type === 'field-access' ? EventType.FieldAccess : EventType.FieldModification;
      const requestID = await event.setFieldRequest(
        executor,
        eventType,
        classInfo.refID,
        targetField.fieldID,
        SuspendPolicy.EventThread,
      );

      const bpID = `bp_${this.breakpointMap.size + 1}`;
      this.breakpointMap.set(bpID, {
        id: bpID,
        requestID,
        location: fieldLocation,
        enabled: true,
        hitCount: 0,
      });
      this.breakpointParams.set(bpID, {
        type: `field-${type}`,
        location: fieldLocation,
        params: { className, fieldName },
      });

      return bpID;
    });
  }

  private async setClassBreakpoint(
    classPattern: string,
    type: 'class-load' | 'class-unload',
  ): Promise<string> {
    return this.deps.executeCommand(async (executor) => {
      // Set class request
      const eventType = type === 'class-load' ? EventType.ClassLoad : EventType.ClassUnload;
      const requestID = await event.setClassRequest(
        executor,
        eventType,
        classPattern,
        SuspendPolicy.EventThread,
      );

      const bpID = `bp_${this.breakpointMap.size + 1}`;
      this.breakpointMap.set(bpID, {
        id: bpID,
        requestID,
        location: classPattern,
        enabled: true,
        hitCount: 0,
      });
      this.breakpointParams.set(bpID, {
        type,
        location: classPattern,
        params: { classPattern },
      });

      return bpID;
    });
  }

  private async setThreadBreakpoint(
    threadID: string,
    type: 'thread-start' | 'thread-death',
  ): Promise<string> {
    return this.deps.executeCommand(async (executor) => {
      // Set thread request
      const eventType = type === 'thread-start' ? EventType.ThreadStart : EventType.ThreadDeath;
      const requestID = await event.setThreadRequest(
        executor,
        eventType,
        threadID,
        SuspendPolicy.EventThread,
      );

      const bpID = `bp_${this.breakpointMap.size + 1}`;
      this.breakpointMap.set(bpID, {
        id: bpID,
        requestID,
        location: threadID,
        enabled: true,
        hitCount: 0,
      });
      this.breakpointParams.set(bpID, {
        type,
        location: threadID,
        params: { threadID },
      });

      return bpID;
    });
  }

  async removeBreakpoint(id: string): Promise<void> {
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      return;
    }

    await this.deps.executeCommand(async (executor) => {
      await event.clearBreakpointRequest(executor, bp.requestID);
    });

    this.breakpointMap.delete(id);
    this.breakpointParams.delete(id);
  }

  async clearBreakpoints(): Promise<void> {
    await this.deps.executeCommand((executor) =>
      event.clearAllBreakpoints(executor),
    );
    this.breakpointMap.clear();
    this.breakpointParams.clear();
  }

  async breakpoints(): Promise<BreakpointInfo[]> {
    return Array.from(this.breakpointMap.values()).map((bp) => ({
      id: bp.id,
      location: bp.location,
      enabled: bp.enabled,
      hitCount: bp.hitCount,
    }));
  }

  async enableBreakpoint(id: string): Promise<void> {
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Breakpoint ${id} not found`,
        { id },
      );
    }
    if (bp.enabled) {
      return; // Already enabled
    }

    // Recreate the EventRequest using stored params
    await this.deps.executeCommand(async (executor) => {
      const stored = this.breakpointParams.get(id);
      if (!stored) {
        throw new APIError(
          ErrorType.InternalError,
          ErrorCodes.InternalError,
          `Breakpoint ${id} params not found for re-creation`,
          { id },
        );
      }

      let newRequestID: number;

      switch (stored.type) {
        case "line": {
          const p = stored.params as Record<string, unknown>;
          const ci = p["classInfo"] as { refID: string };
          const tm = p["targetMethod"] as { methodID: string };
          const ll = p["lineLocation"] as { lineCodeIndex: bigint };
          newRequestID = await event.setBreakpointRequest(
            executor,
            ci.refID,
            tm.methodID,
            ll.lineCodeIndex,
            SuspendPolicy.EventThread,
          );
          break;
        }
        case "method-entry":
        case "method-exit": {
          const p = stored.params as Record<string, unknown>;
          const ci = p["classInfo"] as { refID: string };
          const tm = p["targetMethod"] as { methodID: string };
          const evtType = stored.type === "method-entry" ? EventType.MethodEntry : EventType.MethodExit;
          newRequestID = await event.setMethodRequest(
            executor,
            evtType,
            ci.refID,
            tm.methodID,
            SuspendPolicy.EventThread,
          );
          break;
        }
        case "exception": {
          const p = stored.params as { exceptionRefTypeID: string | null };
          newRequestID = await event.setExceptionRequest(
            executor,
            p.exceptionRefTypeID,
            true,
            true,
            SuspendPolicy.All,
          );
          break;
        }
        case "field-access":
        case "field-modify": {
          const p = stored.params as { className: string; fieldName: string };
          const evtType = stored.type === "field-access" ? EventType.FieldAccess : EventType.FieldModification;
          newRequestID = await event.setFieldRequest(
            executor,
            evtType,
            p.className,
            p.fieldName,
            SuspendPolicy.EventThread,
          );
          break;
        }
        case "class-load":
        case "class-unload": {
          const p = stored.params as { classPattern: string };
          const evtType = stored.type === "class-load" ? EventType.ClassLoad : EventType.ClassUnload;
          newRequestID = await event.setClassRequest(
            executor,
            evtType,
            p.classPattern,
            SuspendPolicy.EventThread,
          );
          break;
        }
        case "thread-start":
        case "thread-death": {
          const p = stored.params as { threadID: string };
          const evtType = stored.type === "thread-start" ? EventType.ThreadStart : EventType.ThreadDeath;
          newRequestID = await event.setThreadRequest(
            executor,
            evtType,
            p.threadID,
            SuspendPolicy.EventThread,
          );
          break;
        }
        default:
          throw new APIError(
            ErrorType.InternalError,
            ErrorCodes.InternalError,
            `Unknown breakpoint type: ${stored.type}`,
            { id, type: stored.type },
          );
      }

      bp.requestID = newRequestID;
      bp.enabled = true;
    });
  }

  async disableBreakpoint(id: string): Promise<void> {
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Breakpoint ${id} not found`,
        { id },
      );
    }
    if (!bp.enabled) {
      return; // Already disabled
    }

    await this.deps.executeCommand(async (executor) => {
      await event.clearBreakpointRequest(executor, bp.requestID);
    });

    bp.enabled = false;
  }

  async getBreakpointInfo(id: string): Promise<ExtendedBreakpointInfo> {
    if (!this.deps.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Breakpoint ${id} not found`,
        { id },
      );
    }

    return {
      id: id,
      location: bp.location,
      enabled: bp.enabled,
      hitCount: bp.hitCount || 0,
      ignoreCount: 0,
      condition: null,
    };
  }

}
