/**
 * Tests for Go/Python/Node tool guards and endpoint resolution
 */

import { describe, expect, it } from "vitest";
import { ensurePprofTarget, resolvePprofEndpoint } from "../tools/go-pprof.js";
import {
  ensurePythonTarget,
  resolvePythonInterpreter,
} from "../tools/python.js";
import { ensureJsTarget, resolveCdpEndpoint } from "../tools/node.js";
import { PerfError } from "../errors.js";
import type { PerfTarget } from "../types.js";

function target(overrides: Partial<PerfTarget> = {}): PerfTarget {
  return { pid: 4242, runtime: "go", source: "pid", ...overrides };
}

describe("runtime target guards", () => {
  it("accepts go targets and endpoint overrides", () => {
    expect(() => ensurePprofTarget(target())).not.toThrow();
    expect(resolvePprofEndpoint(target(), {})).toBe(
      "http://127.0.0.1:6060/debug/pprof/",
    );
    expect(
      resolvePprofEndpoint(target(), { endpoint: "http://h:6060/x" }),
    ).toBe("http://h:6060/x/");
  });

  it("rejects remote go targets without endpoint", () => {
    expect(() => ensurePprofTarget(target({ pid: 0, remote: true }))).toThrow(
      PerfError,
    );
  });

  it("rejects non-python targets", () => {
    expect(() =>
      ensurePythonTarget({ pid: 1, runtime: "jvm", source: "pid" }),
    ).toThrow(PerfError);
    expect(resolvePythonInterpreter(target({ runtime: "python" }), {})).toBe(
      "python3",
    );
  });

  it("resolves CDP endpoints from targets", () => {
    const js: PerfTarget = {
      pid: 1,
      runtime: "js",
      source: "endpoint",
      cdpEndpoint: "ws://127.0.0.1:9229",
    };
    expect(() => ensureJsTarget(js)).not.toThrow();
    expect(resolveCdpEndpoint(js)).toBe("ws://127.0.0.1:9229");
    expect(() =>
      ensureJsTarget({ pid: 1, runtime: "go", source: "pid" }),
    ).toThrow(PerfError);
  });
});
