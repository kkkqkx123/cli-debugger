/**
 * Perf dispatch handlers — Rust capabilities
 */

import type { DispatchContext } from "../context.js";

export async function handleRustBench({
  analyzer,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.rust.bench(options.dir ?? process.cwd());
}

export async function handleRustCpu({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.rust.cpu(t, { durationMs: options.durationMs ?? 5000 });
}

export async function handleRustHeap({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.rust.heap(t);
}

export async function handleRustFlame({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.rust.flamegraph(
    t.pid,
    options.out === undefined ? {} : { outputFile: options.out },
  );
}
