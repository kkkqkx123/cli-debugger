/**
 * resolvePerfTarget input normalization tests
 *
 * A stub resolver captures the normalized ResolveTargetInput so every input
 * shape can be asserted without touching /proc.
 */

import { describe, it, expect, vi } from "vitest";
import { resolvePerfTarget, isPerfTarget } from "../target.js";
import { PerfError } from "../../../perf/errors.js";
import type { PerfTarget } from "../../../perf/types/index.js";

function stubResolver() {
  const resolve = vi.fn(async (input: Record<string, unknown>) => ({
    pid: (input["pid"] as number) ?? 0,
    runtime: (input["runtime"] as string) ?? "jvm",
    source: "pid",
  })) as unknown as (input: unknown) => Promise<PerfTarget>;
  const resolveFromHint = vi.fn(async () => ({
    pid: 7,
    runtime: "jvm",
    source: "hint",
  })) as unknown as (hint: unknown, opts?: unknown) => Promise<PerfTarget>;
  const resolver = { resolve, resolveFromHint };
  return { resolver, resolve, resolveFromHint };
}

describe("resolvePerfTarget input shapes", () => {
  it("resolves a bare PID number", async () => {
    const { resolver, resolve } = stubResolver();
    const target = await resolvePerfTarget(123, { resolver: resolver as never });
    expect(target.pid).toBe(123);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
  });

  it("attaches options sessionId to a PID number", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget(123, { resolver: resolver as never, sessionId: "s1" });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ pid: 123, sessionId: "s1" }));
  });

  it("rejects an empty string input", async () => {
    await expect(resolvePerfTarget("   ")).rejects.toBeInstanceOf(PerfError);
  });

  it("routes http endpoint strings to the endpoint input", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget("http://127.0.0.1:6060/debug/pprof/", { resolver: resolver as never });
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "http://127.0.0.1:6060/debug/pprof/" }),
    );
  });

  it("routes plain names to the name input", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget("node", { resolver: resolver as never });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ name: "node" }));
  });

  it("passes resolved targets through unchanged", async () => {
    const resolved: PerfTarget = { pid: 4242, runtime: "jvm", source: "pid" };
    expect(isPerfTarget(resolved)).toBe(true);
    const target = await resolvePerfTarget(resolved);
    expect(target).toBe(resolved);
  });

  it("normalizes a pid object", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget({ pid: 4242, runtime: "jvm" }, { resolver: resolver as never });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ pid: 4242, runtime: "jvm" }));
  });

  it("normalizes a port object", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget({ port: 9229, host: "127.0.0.1" }, { resolver: resolver as never });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ port: 9229, host: "127.0.0.1" }));
  });

  it("normalizes an endpoint object", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget({ endpoint: "http://h:6060" }, { resolver: resolver as never });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "http://h:6060" }));
  });

  it("routes a jmxEndpoint object through the hint path", async () => {
    const { resolver, resolve, resolveFromHint } = stubResolver();
    // Any object carrying jmxEndpoint is treated as a protocol hint.
    const target = await resolvePerfTarget(
      { jmxEndpoint: "service:jmx:rmi:///jndi/rmi://h:1099/jmxrmi" },
      { resolver: resolver as never },
    );
    expect(target.pid).toBe(7);
    expect(resolveFromHint).toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("normalizes a name object", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget({ name: "node" }, { resolver: resolver as never });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ name: "node" }));
  });

  it("routes a bare protocol hint to resolveFromHint", async () => {
    const { resolver, resolveFromHint } = stubResolver();
    const target = await resolvePerfTarget({ launchPid: 7 }, { resolver: resolver as never });
    expect(target.pid).toBe(7);
    expect(resolveFromHint).toHaveBeenCalled();
  });

  it("routes a jmx hint object to resolveFromHint", async () => {
    const { resolver, resolve, resolveFromHint } = stubResolver();
    await resolvePerfTarget(
      { jmxEndpoint: "service:jmx:rmi:///jndi/rmi://h:1099/jmxrmi", launchPid: 9 },
      { resolver: resolver as never },
    );
    expect(resolveFromHint).toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("prefers the options runtime when the input omits one", async () => {
    const { resolver, resolve } = stubResolver();
    await resolvePerfTarget({ pid: 4242 }, { resolver: resolver as never, runtime: "native" });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ pid: 4242, runtime: "native" }));
  });
});
