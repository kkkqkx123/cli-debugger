/**
 * Perf dispatch handlers — PHP capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireCommand } from "../helpers.js";

export async function handlePhpTrace({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    return analyzer.php.trace(requireCommand(capabilityName, options), {
      ...(options.out === undefined ? {} : { outputDir: options.out }),
    });
  }
}

export async function handlePhpCpu({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.php.cpu(t, {
    durationMs: options.durationMs ?? 5000,
    ...(options.command === undefined ? {} : { command: options.command }),
  });
}

export async function handlePhpDump({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.php.dump(t);
}

export async function handlePhpMemory({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.php.memory(command, {
      ...(options.out === undefined ? {} : { outputDir: options.out }),
    });
  }
}

export async function handlePhpXdebug({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.php.xdebug(command);
  }
}
