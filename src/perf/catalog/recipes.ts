/**
 * Capability recipe table
 *
 * Describes how a capability lands (tools, parser, output, fallback)
 * without growing the dispatch switch. Only implemented capabilities are
 * registered here so the consistency tests never bless unimplemented work.
 */

import type { PerfPlatform, PerfResultKind } from "./definition.js";
import { PERF_RESULT_KINDS } from "./definition.js";
import { getPerfCapability } from "./index.js";
import { DEFAULT_TOOLS } from "../tools/registration.js";

/** Consent gate attached to a recipe */
export type RecipeConsent = "none" | "high-overhead";

/** One capability landing recipe */
export interface CapabilityRecipe {
  /** Canonical capability name */
  capability: string;
  /** Tools in priority order; the first entry is the primary tool */
  tools: string[];
  /** Parser identifier, when the capability consumes text or artifacts */
  parser?: string;
  /** Controlled result kind; must match the catalog outputKind */
  output: PerfResultKind;
  /** Capability recommended when the primary tool is unavailable */
  fallback?: string;
  /** Platforms that can collect the capability */
  platforms?: PerfPlatform[];
  /** Consent gate required before execution */
  consent?: RecipeConsent;
}

/** Recipes for capabilities that are implemented today */
export const CAPABILITY_RECIPES: readonly CapabilityRecipe[] = [
  {
    capability: "native.memcheck",
    tools: ["valgrind"],
    parser: "valgrind-memcheck",
    output: "NativeMemoryCheckResult",
    platforms: ["linux"],
    fallback: "native.massif",
  },
  {
    capability: "native.callgrind",
    tools: ["valgrind"],
    parser: "callgrind",
    output: "CallProfile",
    platforms: ["linux"],
    fallback: "native.cachegrind",
  },
  {
    capability: "native.massif",
    tools: ["valgrind"],
    parser: "massif",
    output: "MemoryProfile",
    platforms: ["linux"],
    fallback: "mem.profile",
  },
  {
    capability: "native.drd",
    tools: ["valgrind"],
    parser: "drd",
    output: "LockAnalysisResult",
    platforms: ["linux"],
    fallback: "thread.lock",
    consent: "high-overhead",
  },
  {
    capability: "python.viztracer",
    tools: ["viztracer"],
    parser: "viztracer-json",
    output: "PerfArtifact",
    platforms: ["linux", "darwin", "win32"],
    fallback: "python.record",
  },
  {
    capability: "benchmark.compare",
    tools: [],
    parser: "benchmark-result",
    output: "BenchmarkResult",
  },
  {
    capability: "profile.diff",
    tools: [],
    parser: "cpu-profile-input",
    output: "CpuDiffResult",
    fallback: "cpu.profile",
  },
  {
    capability: "symbolize",
    tools: ["addr2line", "llvm-symbolizer", "eu-addr2line"],
    parser: "folded-stacks",
    output: "SymbolizedProfile",
    fallback: "cpu.profile",
  },
  {
    capability: "go.benchstat",
    tools: ["go-pprof"],
    parser: "go-bench",
    output: "BenchmarkResult",
    fallback: "go.bench",
  },
  {
    capability: "go.gctrace",
    tools: [],
    parser: "gctrace-text",
    output: "GcAnalysisResult",
    fallback: "gc.sample",
  },
  {
    capability: "node.prof",
    tools: ["node-prof"],
    parser: "node-prof-process",
    output: "CpuProfile",
    fallback: "node.cpu",
  },
  {
    capability: "ruby.callgrind",
    tools: ["ruby-prof"],
    parser: "cachegrind",
    output: "CallProfile",
    fallback: "ruby.cpu",
  },
  {
    capability: "python.memray",
    tools: ["memray"],
    parser: "memray-json",
    output: "MemoryProfile",
    platforms: ["linux", "darwin"],
    fallback: "python.record",
  },
  {
    capability: "python.tracemalloc",
    tools: [],
    parser: "tracemalloc-json",
    output: "MemoryTrace",
    fallback: "mem.profile",
  },
  {
    capability: "python.gc",
    tools: [],
    parser: "gc-stats-json",
    output: "GcAnalysisResult",
    fallback: "gc.sample",
  },
  {
    capability: "php.trace",
    tools: ["xdebug"],
    parser: "xdebug-trace",
    output: "CallProfile",
    fallback: "php.xdebug",
    consent: "high-overhead",
  },
  {
    capability: "jvm.jmh",
    tools: [],
    parser: "jmh-result",
    output: "BenchmarkResult",
  },
  {
    capability: "jvm.jfr.events",
    tools: ["jfr"],
    parser: "jfr-events-json",
    output: "JfrEventsResult",
    fallback: "gc.jfr",
  },
  {
    capability: "go.pprof.diff",
    tools: [],
    parser: "pprof-diff-input",
    output: "CpuDiffResult",
    fallback: "profile.diff",
  },
  {
    capability: "node.heap.diff",
    tools: [],
    parser: "v8-heap-snapshot",
    output: "HeapDiffResult",
    fallback: "node.heap",
  },
  {
    capability: "dotnet.bench",
    tools: [],
    parser: "benchmarkdotnet-json",
    output: "BenchmarkResult",
  },
  {
    capability: "dotnet.gcdump.diff",
    tools: ["dotnet-gcdump"],
    parser: "dotnet-gcdump",
    output: "HeapDiffResult",
    fallback: "dotnet.heap",
  },
  {
    capability: "dotnet.sos",
    tools: ["dotnet-dump"],
    parser: "sos-output",
    output: "CommandResult",
    fallback: "dotnet.heap",
    consent: "high-overhead",
  },
  {
    capability: "dotnet.trace.providers",
    tools: ["dotnet-trace"],
    parser: "tool-listing",
    output: "string[]",
  },
  {
    capability: "native.gprof",
    tools: ["gprof"],
    parser: "gprof-flat",
    output: "CallProfile",
    fallback: "native.callgrind",
  },
  {
    capability: "native.perf.mem",
    tools: ["perf"],
    parser: "perf-report",
    output: "CpuProfile",
    fallback: "cpu.profile",
  },
  {
    capability: "native.perf.sched",
    tools: ["perf"],
    parser: "perf-sched-report",
    output: "SchedulerAnalysis",
    fallback: "cpu.offcpu",
  },
  {
    capability: "native.eu-stack",
    tools: ["eu-stack"],
    parser: "native-stack-dump",
    output: "ThreadDump",
    fallback: "native.pstack",
  },
  {
    capability: "native.pstack",
    tools: ["pstack"],
    parser: "native-stack-dump",
    output: "ThreadDump",
    fallback: "native.gdbstack",
  },
  {
    capability: "native.bpftrace",
    tools: ["bpftrace"],
    parser: "bpftrace-output",
    output: "CommandResult",
    fallback: "syscall.summary",
    consent: "high-overhead",
  },
  {
    capability: "native.bcc",
    tools: [],
    parser: "bcc-output",
    output: "CommandResult",
    fallback: "native.bpftrace",
    consent: "high-overhead",
  },
  {
    capability: "native.heaptrack",
    tools: ["heaptrack"],
    parser: "heaptrack-print",
    output: "MemoryProfile",
    platforms: ["linux"],
    fallback: "native.massif",
  },
  {
    capability: "native.dhat",
    tools: ["valgrind"],
    parser: "dhat",
    output: "MemoryProfile",
    platforms: ["linux"],
    fallback: "native.massif",
  },
  {
    capability: "native.perf.top",
    tools: ["perf"],
    parser: "perf-top",
    output: "CpuProfile",
    platforms: ["linux"],
    fallback: "cpu.profile",
  },
  {
    capability: "native.annotate",
    tools: ["perf"],
    parser: "perf-annotate",
    output: "AnnotateResult",
    platforms: ["linux"],
    fallback: "cpu.profile",
  },
  {
    capability: "native.perf.script",
    tools: ["perf"],
    parser: "perf-script",
    output: "ScriptExport",
    platforms: ["linux"],
    fallback: "cpu.profile",
  },
  {
    capability: "native.perf.trace",
    tools: ["perf"],
    parser: "perf-trace",
    output: "TraceTimeline",
    platforms: ["linux"],
    fallback: "syscall.summary",
  },
  {
    capability: "native.ftrace",
    tools: ["trace-cmd"],
    parser: "trace-cmd",
    output: "FunctionTrace",
    platforms: ["linux"],
    fallback: "native.perf.trace",
    consent: "high-overhead",
  },
  {
    capability: "syscall.library",
    tools: ["ltrace"],
    parser: "strace-summary",
    output: "SyscallSummary",
    platforms: ["linux"],
    fallback: "syscall.summary",
  },
];

const RECIPE_INDEX = new Map<string, CapabilityRecipe>(
  CAPABILITY_RECIPES.map((recipe) => [recipe.capability, recipe]),
);

/** Look up the recipe for a capability */
export function getCapabilityRecipe(name: string): CapabilityRecipe | undefined {
  return RECIPE_INDEX.get(name.trim().toLowerCase());
}

/** Capability names that have a recipe */
export function capabilityRecipeNames(): string[] {
  return [...RECIPE_INDEX.keys()];
}

/** One consistency issue found in the recipe table */
export interface RecipeValidationIssue {
  capability: string;
  message: string;
}

/**
 * Validate recipes against the catalog and the built-in tool registry.
 *
 * Returns an empty array when the table is internally consistent.
 */
export function validateCapabilityRecipes(
  recipes: readonly CapabilityRecipe[] = CAPABILITY_RECIPES,
): RecipeValidationIssue[] {
  const issues: RecipeValidationIssue[] = [];
  const toolNames = new Set(DEFAULT_TOOLS.map((definition) => definition.name));

  for (const recipe of recipes) {
    const capability = getPerfCapability(recipe.capability);
    if (capability === undefined) {
      issues.push({
        capability: recipe.capability,
        message: "recipe references an unknown capability",
      });
      continue;
    }
    if (!PERF_RESULT_KINDS.includes(recipe.output)) {
      issues.push({
        capability: recipe.capability,
        message: `unknown result kind '${recipe.output}'`,
      });
    }
    if (capability.outputKind !== recipe.output) {
      issues.push({
        capability: recipe.capability,
        message: `output '${recipe.output}' differs from catalog outputKind '${capability.outputKind}'`,
      });
    }
    if (recipe.fallback !== undefined) {
      if (recipe.fallback === recipe.capability) {
        issues.push({
          capability: recipe.capability,
          message: "fallback must not reference itself",
        });
      } else if (getPerfCapability(recipe.fallback) === undefined) {
        issues.push({
          capability: recipe.capability,
          message: `fallback '${recipe.fallback}' is not a known capability`,
        });
      }
    }
    if (recipe.consent === "high-overhead" && capability.destructive !== true) {
      issues.push({
        capability: recipe.capability,
        message: "high-overhead consent requires destructive: true in the catalog",
      });
    }
    for (const tool of recipe.tools) {
      if (!toolNames.has(tool)) {
        issues.push({
          capability: recipe.capability,
          message: `tool '${tool}' has no built-in definition`,
        });
      }
    }
    if (recipe.platforms !== undefined && capability.platforms !== undefined) {
      for (const platform of recipe.platforms) {
        if (!capability.platforms.includes(platform)) {
          issues.push({
            capability: recipe.capability,
            message: `platform '${platform}' is not declared by the catalog`,
          });
        }
      }
    }
  }

  return issues;
}