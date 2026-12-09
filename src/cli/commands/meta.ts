import process from "node:process";
import type { Command } from "commander";
import { PROTOCOL_VERSION } from "../../daemon/protocol.js";
import { PACKAGE_VERSION } from "../../version.js";
import { context } from "../context.js";
import { writeResult } from "../formatter.js";

/** Machine-readable version envelope shared by external integrators. */
export interface VersionInfo {
  package: string;
  protocolVersion: number;
  node: string;
  platform: string;
}

/**
 * Build the version envelope emitted by `dap version --json`.
 *
 * Exported so tests can lock the exact field set external integrators depend
 * on. Deleting or renaming a field here is a contract change and must fail a
 * test rather than silently disappearing from the machine output.
 */
export function buildVersionInfo(): VersionInfo {
  return {
    package: PACKAGE_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
  };
}

export function registerMetaCommands(program: Command): void {
// ─── version - Machine-readable version probe ───────────────────────────────

program
  .command("version")
  .description("Show package, daemon protocol and runtime versions (machine-readable with --json)")
  .action(() => {
    const info = buildVersionInfo();
    if (context.outputMode === "json") {
      writeResult("version", info, context.outputMode);
      return;
    }
    writeResult("Package", info.package, context.outputMode);
    writeResult("Protocol", String(info.protocolVersion), context.outputMode);
    writeResult("Node", info.node, context.outputMode);
    writeResult("Platform", info.platform, context.outputMode);
  });
}
