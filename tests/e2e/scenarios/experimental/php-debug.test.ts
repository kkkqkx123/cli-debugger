/**
 * Protocol-level E2E for the PHP debug adapter (hosted).
 *
 * PHP has no single canonical CLI adapter, so the launch command must be
 * provided through DEBUGGER_E2E_PHP_ADAPTER (JSON array recommended).
 * The scenario skips when the variable is absent or php is missing.
 */

import { describe, expect, it } from "vitest";
import { PhpClient } from "../../../../src/protocol/php/client.js";
import {
  adapterCommandFromEnv,
  hasCommand,
  writeTempFile,
} from "../../fixtures/dap-hosting.js";
import type { DebugConfig } from "../../../../src/types/config.js";

const ADAPTER_COMMAND = adapterCommandFromEnv("DEBUGGER_E2E_PHP_ADAPTER");
const RUNNABLE = ADAPTER_COMMAND !== null && hasCommand("php");

const SCRIPT = [
  "<?php",
  "function add($left, $right) {",
  "    return $left + $right;",
  "}",
  "$total = 0;",
  "for ($i = 1; $i <= 10; $i++) {",
  "    $total = add($total, $i);",
  "    echo $total, PHP_EOL;",
  "}",
  "sleep(5);",
].join("\n");

describe.skipIf(!RUNNABLE)("Experimental protocol E2E (php, hosted adapter)", () => {
  it("attaches through the provided hosted adapter", async () => {
    const script = await writeTempFile("php-e2e-", "app.php", SCRIPT);
    const port = 4833;
    const client = new PhpClient({
      protocol: "php",
      host: "127.0.0.1",
      port,
      timeout: 30000,
      adapterHosting: { command: ADAPTER_COMMAND!, port, waitFor: 20000 },
    } as unknown as DebugConfig);
    try {
      await client.connect();
      expect(client.isConnected()).toBe(true);

      const threads = await client.threads();
      expect(threads.length).toBeGreaterThan(0);

      const version = await client.version();
      expect(version.runtimeName).toBe("php");
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 90000);
});
