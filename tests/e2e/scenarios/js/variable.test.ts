/**
 * JavaScript/js-debug Variable Inspection E2E Tests
 *
 * Scenario: user inspects locals and nested object fields at a breakpoint.
 *
 * Prerequisites: js-debug standalone adapter via CLI_DEBUGGER_JS_DEBUG_ADAPTER.
 */

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { JsDebugClient } from "../../../../src/protocol/index.js";
import * as path from "node:path";
import {
  launchJsDebugStack,
  terminateJsStack,
  checkNodeAvailable,
} from "../../fixtures/js-launch.js";
import type { LaunchedJsStack } from "../../fixtures/js-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";

let nodeAvail = false;

beforeAll(async () => {
  nodeAvail = (await checkNodeAvailable()) !== null;
});

let stack: LaunchedJsStack | null = null;
let client: JsDebugClient | null = null;

afterEach(async () => {
  if (client) {
    await client.close().catch(() => {});
    client = null;
  }
  if (stack) {
    await terminateJsStack(stack).catch(() => {});
    stack = null;
  }
});

const FIXTURE_DIR = path.join(__dirname, "..", "..", "fixtures", "js");

describe("JavaScript Variable E2E", () => {
  it("should list locals at a breakpoint", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack();
    client = new JsDebugClient({
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
      cwd: FIXTURE_DIR,
    });
    await client.connect();

    const source = path.join(FIXTURE_DIR, "simple_app.js");
    // Break inside processData after total/count/avg are computed
    await client.setBreakpoint(`${source}:25`);
    await client.resume();
    const event = await client.waitForStopEvent(20000);
    expect(event).not.toBeNull();

    const threads = await client.threads();
    const locals = await client.locals(threads[0]!.id, 0);
    const names = locals.map((v) => v.name);
    expect(names).toContain("data");
    expect(names).toContain("total");
    expect(names).toContain("count");

    const total = locals.find((v) => v.name === "total");
    expect(total).toBeDefined();
    expect(String(total!.value)).toBe("15");

    await client.resume();
  });

  it("should expand a nested object variable", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack();
    client = new JsDebugClient({
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
      cwd: FIXTURE_DIR,
    });
    await client.connect();

    const source = path.join(FIXTURE_DIR, "simple_app.js");
    await client.setBreakpoint(`${source}:25`);
    await client.resume();
    await client.waitForStopEvent(20000);

    const threads = await client.threads();
    const locals = await client.locals(threads[0]!.id, 0);
    const data = locals.find((v) => v.name === "data");
    expect(data).toBeDefined();
    expect(data!.isPrimitive).toBe(false);

    // data is an array; expanding it yields indexed elements
    const fields = await client.fields(String(data!.objectId ?? ""));
    expect(fields.length).toBeGreaterThan(0);
    expect(fields[0]!.name).toBe("0");

    await client.resume();
  });

  it("should evaluate an expression in the stopped context", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack();
    client = new JsDebugClient({
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
      cwd: FIXTURE_DIR,
    });
    await client.connect();

    const source = path.join(FIXTURE_DIR, "simple_app.js");
    await client.setBreakpoint(`${source}:25`);
    await client.waitForStopEvent(20000);

    const threads = await client.threads();
    const result = await client.eval("total + count", threads[0]!.id, 0);
    expect(result.value).not.toBeNull();
    expect(String(result.value)).toContain("20");

    await client.resume();
  });
});
