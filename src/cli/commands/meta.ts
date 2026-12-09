import process from "node:process";
import type { Command } from "commander";
import { PROTOCOL_VERSION } from "../../daemon/protocol.js";
import { PACKAGE_VERSION } from "../../version.js";
import { context } from "../context.js";
import { writeResult } from "../formatter.js";

export function registerMetaCommands(program: Command): void {
// ─── version - Machine-readable version probe ───────────────────────────────

program
  .command("version")
  .description("Show package, daemon protocol and runtime versions (machine-readable with --json)")
  .action(() => {
    const info = {
      package: PACKAGE_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
    };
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
