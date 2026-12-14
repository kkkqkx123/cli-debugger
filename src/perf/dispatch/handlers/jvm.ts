/**
 * Perf dispatch handlers — JVM capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireCommand, readRequiredText } from "../helpers.js";
import { PerfError, PerfErrorCode } from "../../errors.js";

export async function handleJvmJmh({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    if (options.file !== undefined && options.file.trim() !== "") {
      const { parseJmhResult } = await import("../../parsers/jvm/jmh.js");
      return parseJmhResult(
        await readRequiredText(capabilityName, "--file", options.file),
        options.file,
      );
    }
    return analyzer.jvm.jmh(requireCommand(capabilityName, options));
  }
}

export async function handleJvmJfrEvents({
  analyzer,
  t,
  options,
  capabilityName,
  target,
}: DispatchContext): Promise<unknown> {
  {
    if (options.file !== undefined && options.file.trim() !== "") {
      return analyzer.jvm.jfrEvents(options.file);
    }
    if (target === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `Capability '${capabilityName}' requires a target when --file is omitted`,
        [
          "Pass --file with an existing .jfr recording, or resolve a JVM target.",
        ],
      );
    }
    const { captureJfrEvents } = await import("../../tools/jfr.js");
    return captureJfrEvents(t, {
      durationMs: options.durationMs ?? 15000,
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(analyzer.commandRunner === undefined
        ? {}
        : { runner: analyzer.commandRunner }),
    });
  }
}
