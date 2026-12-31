/**
 * Capability entries
 *
 * Static catalog data without lookup logic. The catalog is physically split by
 * runtime under capabilities/, and this module re-assembles it in an explicit
 * canonical order so array ordering no longer depends on module split order.
 */

import type { PerfCapability } from "./definition.js";
import { CORE_CAPABILITIES } from "./capabilities/core.js";
import { JVM_CAPABILITIES } from "./capabilities/jvm.js";
import { GO_CAPABILITIES } from "./capabilities/go.js";
import { PYTHON_CAPABILITIES } from "./capabilities/python.js";
import { NODE_CAPABILITIES } from "./capabilities/node.js";
import { RUST_CAPABILITIES } from "./capabilities/rust.js";
import { DOTNET_CAPABILITIES } from "./capabilities/dotnet.js";
import { RUBY_CAPABILITIES } from "./capabilities/ruby.js";
import { PHP_CAPABILITIES } from "./capabilities/php.js";
import { NATIVE_CAPABILITIES } from "./capabilities/native.js";

/** Canonical capability order, preserved from the pre-split catalog. */
const CAPABILITY_ORDER: readonly string[] = [
  "cpu.profile",
  "cpu.stat",
  "cpu.offcpu",
  "cpu.c2c",
  "cpu.async",
  "mem.heap",
  "mem.histo",
  "mem.dump",
  "mem.diff",
  "mem.profile",
  "thread.dump",
  "thread.hang",
  "thread.lock",
  "gc.sample",
  "gc.jfr",
  "trace.run",
  "io.profile",
  "syscall.summary",
  "syscall.library",
  "system.snapshot",
  "vm.jinfo",
  "vm.nmt",
  "vm.jattach",
  "doctor",
  "checkup",
  "baseline",
  "diagnose",
  "go.cpu",
  "go.heap",
  "go.goroutine",
  "go.block",
  "go.mutex",
  "go.trace",
  "go.bench",
  "go.benchstat",
  "go.gctrace",
  "jvm.jmh",
  "jvm.jfr.events",
  "python.dump",
  "python.record",
  "python.instrument",
  "python.scalene",
  "python.line",
  "python.viztracer",
  "python.memray",
  "python.tracemalloc",
  "python.gc",
  "node.cpu",
  "node.heap",
  "node.gc",
  "node.report",
  "node.loop",
  "node.snapshot",
  "node.prof",
  "rust.cpu",
  "rust.heap",
  "rust.flame",
  "rust.bench",
  "dotnet.cpu",
  "dotnet.heap",
  "dotnet.gc",
  "dotnet.threads",
  "dotnet.counters",
  "dotnet.dump",
  "dotnet.bench",
  "dotnet.gcdump.diff",
  "dotnet.sos",
  "dotnet.trace.providers",
  "ruby.cpu",
  "ruby.dump",
  "ruby.memory",
  "ruby.instrument",
  "ruby.callgrind",
  "php.cpu",
  "php.dump",
  "php.memory",
  "php.xdebug",
  "php.trace",
  "native.memcheck",
  "native.callgrind",
  "native.massif",
  "native.drd",
  "native.gperftools",
  "native.cachegrind",
  "native.helgrind",
  "native.symbols",
  "native.gdbstack",
  "go.pprof.diff",
  "node.heap.diff",
  "native.gprof",
  "native.heaptrack",
  "native.dhat",
  "native.perf.top",
  "native.annotate",
  "native.perf.script",
  "native.perf.trace",
  "native.ftrace",
  "native.perf.mem",
  "native.perf.sched",
  "native.eu-stack",
  "native.pstack",
  "native.bpftrace",
  "native.bcc",
  "benchmark.compare",
  "profile.diff",
  "symbolize",
  "flame.render",
  "speedscope.convert",
  "push.continuous",
];

const ALL_CAPABILITIES: readonly PerfCapability[] = [
  ...CORE_CAPABILITIES,
  ...JVM_CAPABILITIES,
  ...GO_CAPABILITIES,
  ...PYTHON_CAPABILITIES,
  ...NODE_CAPABILITIES,
  ...RUST_CAPABILITIES,
  ...DOTNET_CAPABILITIES,
  ...RUBY_CAPABILITIES,
  ...PHP_CAPABILITIES,
  ...NATIVE_CAPABILITIES,
];

const BY_NAME = new Map(ALL_CAPABILITIES.map((entry) => [entry.name, entry] as const));

function ordered(name: string): PerfCapability {
  const entry = BY_NAME.get(name);
  if (entry === undefined) {
    throw new Error(`capability catalog is missing entry: ${name}`);
  }
  return entry;
}

/** Canonical capability catalog (explicit order preserved). */
export const PERF_CAPABILITIES: readonly PerfCapability[] = CAPABILITY_ORDER.map(ordered);
