/**
 * Tests for target resolution
 */

import { describe, expect, it } from "vitest";
import type { ProcessDiscoverer } from "../../../platform/interface.js";
import { PerfError } from "../../errors.js";
import { TargetResolver } from "../index.js";
import type { ProcReader } from "../../tools/proc.js";

const PID = 4242;

function createDiscoverer(): ProcessDiscoverer {
  return {
    async findProcesses() {
      return [{ pid: PID, name: "java", command: "java -jar app.jar" }];
    },
    async findProcessByPort(port) {
      return port === 5005 ? { pid: PID, name: "java" } : null;
    },
    async findProcessByName(name) {
      return name === "java" ? [{ pid: PID, name: "java" }] : [];
    },
    async isPortInUse(port) {
      return port === 5005;
    },
  };
}

function createProc(): ProcReader {
  return {
    async cmdline(pid) {
      return pid === PID
        ? ["/usr/lib/jvm/java-17/bin/java", "-jar", "app.jar"]
        : null;
    },
    async status(pid) {
      return pid === PID ? { uid: 1000, name: "java" } : null;
    },
    async stat(pid) {
      return pid === PID ? { startTime: 12345 } : null;
    },
    async exe(pid) {
      return pid === PID ? "/usr/lib/jvm/java-17/bin/java" : null;
    },
    async environ(pid) {
      return pid === PID ? { JAVA_HOME: "/usr/lib/jvm/java-17" } : null;
    },
  };
}

describe("TargetResolver", () => {
  it("resolves a PID and enriches runtime, uid, start time and JDK home", async () => {
    const resolver = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: createProc(),
    });

    const target = await resolver.byPid(PID);
    expect(target.pid).toBe(PID);
    expect(target.runtime).toBe("jvm");
    expect(target.uid).toBe(1000);
    expect(target.startTime).toBe(12345);
    expect(target.jdkHome).toBe("/usr/lib/jvm/java-17");
    expect(target.source).toBe("pid");
  });

  it("resolves a launch PID hint", async () => {
    const resolver = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: createProc(),
    });

    const target = await resolver.resolveFromHint({
      launchPid: PID,
      runtime: "jvm",
    });
    expect(target.pid).toBe(PID);
    expect(target.runtime).toBe("jvm");
  });

  it("resolves a port to the listening process", async () => {
    const resolver = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: createProc(),
    });

    const target = await resolver.byPort(5005);
    expect(target.pid).toBe(PID);
    expect(target.source).toBe("port");
  });

  it("fails when the port has no listener", async () => {
    const resolver = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: createProc(),
    });

    await expect(resolver.byPort(6000)).rejects.toBeInstanceOf(PerfError);
  });

  it("detects PID reuse", async () => {
    const resolver = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: createProc(),
    });
    const target = await resolver.byPid(PID);

    const reused = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: {
        ...createProc(),
        async stat(pid) {
          return pid === PID ? { startTime: 99999 } : null;
        },
      },
    });

    await expect(reused.validate(target)).rejects.toBeInstanceOf(PerfError);
  });

  it("rejects an unknown PID", async () => {
    const resolver = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: createProc(),
    });

    await expect(resolver.byPid(9999)).rejects.toBeInstanceOf(PerfError);
  });

  it("maps deno and bun to js", async () => {
    for (const binary of ["/usr/bin/deno", "/usr/local/bin/bun"]) {
      const baseName = binary.split("/").pop() ?? "deno";
      const resolver = new TargetResolver({
        discoverer: createDiscoverer(),
        proc: {
          ...createProc(),
          async cmdline(pid) {
            return pid === PID ? [binary, "run", "app.ts"] : null;
          },
          async exe(pid) {
            return pid === PID ? binary : null;
          },
          async status(pid) {
            return pid === PID ? { uid: 1000, name: baseName } : null;
          },
        },
      });
      const target = await resolver.byPid(PID);
      expect(target.runtime).toBe("js");
    }
  });

  it("maps pypy to python", async () => {
    const resolver = new TargetResolver({
      discoverer: createDiscoverer(),
      proc: {
        ...createProc(),
        async cmdline(pid) {
          return pid === PID ? ["pypy3", "app.py"] : null;
        },
        async exe(pid) {
          return pid === PID ? "/usr/bin/pypy3" : null;
        },
        async status(pid) {
          return pid === PID ? { uid: 1000, name: "pypy3" } : null;
        },
      },
    });
    const target = await resolver.byPid(PID);
    expect(target.runtime).toBe("python");
  });

  it("maps cargo build outputs to rust on posix and windows paths", async () => {
    for (const exe of ["/work/app/target/debug/app", "C:\\work\\app\\target\\release\\app.exe"]) {
      const resolver = new TargetResolver({
        discoverer: createDiscoverer(),
        proc: {
          ...createProc(),
          async cmdline(pid) {
            return pid === PID ? [exe] : null;
          },
          async exe(pid) {
            return pid === PID ? exe : null;
          },
          async status(pid) {
            return pid === PID ? { uid: 1000, name: "app" } : null;
          },
        },
      });
      const target = await resolver.byPid(PID);
      expect(target.runtime).toBe("rust");
    }
  });
});