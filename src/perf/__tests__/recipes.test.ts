import { describe, it, expect } from "vitest";
import {
  CAPABILITY_RECIPES,
  capabilityRecipeNames,
  getCapabilityRecipe,
  validateCapabilityRecipes,
} from "../catalog/recipes.js";
import { getPerfCapability, PERF_CAPABILITIES, PERF_RESULT_KINDS } from "../catalog/index.js";
import { DEFAULT_TOOLS } from "../tools/registration.js";

const P1_CAPABILITIES = [
  "benchmark.compare",
  "profile.diff",
  "symbolize",
  "go.benchstat",
  "node.prof",
  "ruby.callgrind",
];

describe("capability recipes", () => {
  it("is internally consistent", () => {
    expect(validateCapabilityRecipes()).toEqual([]);
  });

  it("covers every P1 capability landed in this batch", () => {
    for (const name of P1_CAPABILITIES) {
      expect(getCapabilityRecipe(name), name).toBeDefined();
      expect(getPerfCapability(name)?.implemented, name).toBe(true);
    }
  });

  it("keeps catalog output kinds inside the controlled vocabulary", () => {
    for (const entry of PERF_CAPABILITIES) {
      expect(PERF_RESULT_KINDS as readonly string[], entry.name).toContain(entry.outputKind);
    }
  });

  it("registers every tool referenced by a recipe", () => {
    const registered = new Set(DEFAULT_TOOLS.map((definition) => definition.name));
    for (const recipe of CAPABILITY_RECIPES) {
      for (const tool of recipe.tools) {
        expect(registered.has(tool), `${recipe.capability}: ${tool}`).toBe(true);
      }
    }
  });

  it("exposes recipe names in a stable, unique order", () => {
    const names = capabilityRecipeNames();
    expect(new Set(names).size).toBe(names.length);
  });

  it("reports an unknown capability", () => {
    const issues = validateCapabilityRecipes([
      {
        capability: "does.not.exist",
        tools: [],
        output: "BenchmarkResult",
      },
    ]);
    expect(issues.some((issue) => issue.message.includes("unknown capability"))).toBe(true);
  });

  it("reports self-referencing fallbacks", () => {
    const issues = validateCapabilityRecipes([
      {
        capability: "go.benchstat",
        tools: ["go-pprof"],
        output: "BenchmarkResult",
        fallback: "go.benchstat",
      },
    ]);
    expect(issues.some((issue) => issue.message.includes("must not reference itself"))).toBe(true);
  });
});