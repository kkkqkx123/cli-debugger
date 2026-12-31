import { describe, expect, it } from "vitest";
import { parseTraceCmdReport } from "../native/trace-cmd.js";
import { PerfError } from "../../errors.js";

const FUNCTION_GRAPH = [
  "  <...>-100 [001] d..1 1000.000000: func_a() {",
  "  <...>-100 [001] d..1 1000.000100:   func_b();",
  "  <...>-100 [001] d..1 1000.000200:   func_c() {",
  "  <...>-100 [001] d..1 1000.000300:     func_d();",
  "  <...>-100 [001] d..1 1000.000400:   }",
  "  <...>-100 [001] d..1 1000.000600: }",
].join("\n");

const FUNCTION_TRACE = [
  "  <...>-100 [001] d..1 1000.000000: func_b <- func_a",
  "  <...>-100 [001] d..1 1000.000010: func_c <- func_a",
  "  <...>-100 [001] d..1 1000.000020: func_b <- func_a",
].join("\n");

describe("parseTraceCmdReport", () => {
  it("aggregates function_graph blocks into inclusive/self times", () => {
    const trace = parseTraceCmdReport(FUNCTION_GRAPH, {
      tracer: "function_graph",
      durationMs: 5000,
    });
    expect(trace.tool).toBe("trace-cmd");
    expect(trace.tracer).toBe("function_graph");
    expect(trace.totalEvents).toBe(4);
    const a = trace.functions.find((entry) => entry.name === "func_a");
    const c = trace.functions.find((entry) => entry.name === "func_c");
    const b = trace.functions.find((entry) => entry.name === "func_b");
    expect(a?.totalMs).toBeCloseTo(0.6, 3);
    expect(a?.selfMs).toBeCloseTo(0.4, 3);
    expect(c?.totalMs).toBeCloseTo(0.2, 3);
    expect(b?.calls).toBe(1);
    // sorted by total time, so the outer frame is first
    expect(trace.functions[0]?.name).toBe("func_a");
  });

  it("counts caller/callee pairs for the function tracer", () => {
    const trace = parseTraceCmdReport(FUNCTION_TRACE, { tracer: "function" });
    expect(trace.tracer).toBe("function");
    expect(trace.totalEvents).toBe(3);
    const b = trace.functions.find((entry) => entry.name === "func_b");
    const c = trace.functions.find((entry) => entry.name === "func_c");
    expect(b?.calls).toBe(2);
    expect(c?.calls).toBe(1);
  });

  it("ignores stray lines but throws when nothing matches", () => {
    expect(() =>
      parseTraceCmdReport("tracer: function_graph\nno events here\n"),
    ).toThrow(PerfError);
  });
});
