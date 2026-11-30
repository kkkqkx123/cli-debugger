/**
 * Artifact I/O helpers
 *
 * Profiling tools write files next to the process that runs them. When a
 * daemon or SSH runner is in use, those files live on the target host, so
 * reads and cleanup must go through the runner instead of local fs.
 */

import fs from "node:fs/promises";
import type { ExternalCommandRunner } from "./runner.js";

/** Read a profiling artifact as UTF-8 text */
export async function readArtifactText(
  runner: ExternalCommandRunner | undefined,
  file: string,
): Promise<string> {
  if (runner?.readFile !== undefined) {
    return (await runner.readFile(file)).toString("utf8");
  }
  return fs.readFile(file, "utf8");
}

/** Remove a profiling artifact, locally or on the target host */
export async function removeArtifact(
  runner: ExternalCommandRunner | undefined,
  file: string,
): Promise<void> {
  if (runner !== undefined) {
    if (runner.removeFile !== undefined) {
      await runner.removeFile(file).catch(() => undefined);
    }
    return;
  }
  await fs.rm(file, { force: true }).catch(() => undefined);
}
