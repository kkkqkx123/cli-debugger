/**
 * Perf dispatch handlers — Python capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireCommand, readRequiredText } from "../helpers.js";

export async function handlePythonDump({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.python.dump(t);
}

export async function handlePythonRecord({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.python.record(t, { durationMs: options.durationMs ?? 8000 });
}

export async function handlePythonInstrument({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.python.pyinstrument(command);
  }
}

export async function handlePythonScalene({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.python.scalene(command);
  }
}

export async function handlePythonLine({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.python.lineProfile(command);
  }
}

export async function handlePythonViztracer({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.python.viztracer(command, {
      ...(options.out === undefined ? {} : { outputFile: options.out }),
    });
  }
}

export async function handlePythonMemray({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    if (options.file !== undefined && options.file.trim() !== "") {
      const { parseMemrayJson } =
        await import("../../parsers/python/memray.js");
      const text = await readRequiredText(
        capabilityName,
        "--file",
        options.file,
      );
      return parseMemrayJson(text, { file: options.file });
    }
    return analyzer.python.memray(requireCommand(capabilityName, options), {
      ...(options.out === undefined ? {} : { outputFile: options.out }),
    });
  }
}

export async function handlePythonTracemalloc({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    return analyzer.python.tracemalloc(requireCommand(capabilityName, options));
  }
}

export async function handlePythonGc({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    return analyzer.python.gcStats(requireCommand(capabilityName, options));
  }
}
