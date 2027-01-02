/**
 * CDP RemoteObject mapping
 *
 * Resolves CDP RemoteObject property results into the SDK's Variable shape.
 * Extracted from CdpDebugClient so remote-object parsing lives in a focused
 * module; the client delegates and shares its transport accessor.
 */

import type { CdpTransport } from "../../cdp/transport.js";
import type { Variable } from "../../types/debug.js";
import type { RemoteObject } from "./cdp-client.js";

/** RemoteObject property resolution for the CDP client */
export class CdpRemoteObjects {
  constructor(private readonly requireTransport: () => CdpTransport) {}

  async getPropertiesAsVariables(objectId: string): Promise<Variable[]> {
    const response = await this.requireTransport().send("Runtime.getProperties", {
      objectId,
      ownProperties: true,
    });
    const result = (response["result"] as Array<{ name?: string; value?: RemoteObject }>) ?? [];
    const out: Variable[] = [];
    for (const item of result) {
      if (!item.name || item.name.startsWith("__")) continue;
      const parsed = this.parseRemoteObject(item.value);
      out.push({
        name: item.name,
        type: parsed.type,
        value: parsed.value,
        isPrimitive: parsed.isPrimitive,
        isNull: parsed.isNull,
        ...(parsed.objectId ? { objectId: parsed.objectId } : {}),
      });
    }
    return out;
  }

  parseRemoteObject(obj: RemoteObject | undefined): {
    value: unknown;
    type: string;
    isPrimitive: boolean;
    isNull: boolean;
    objectId?: string;
  } {
    if (!obj) {
      return { value: null, type: "unknown", isPrimitive: true, isNull: true };
    }
    const isNull =
      obj.subtype === "null" ||
      obj.value === null ||
      obj.type === "undefined" ||
      (obj.type === "object" && obj.subtype === "undefined");
    const isPrimitive = obj.type !== "object" || isNull;
    let value: unknown;
    if (isNull) {
      value = null;
    } else if (obj.type === "object") {
      value = obj.description ?? obj.className ?? "Object";
    } else {
      value = obj.value;
    }
    return {
      value,
      type: obj.type ?? "unknown",
      isPrimitive,
      isNull,
      ...(obj.objectId && !isNull ? { objectId: obj.objectId } : {}),
    };
  }
}
