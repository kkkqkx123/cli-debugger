/**
 * Unit tests for remote endpoint parsing and classification
 */

import { describe, expect, it } from "vitest";
import { TargetResolver } from "../../target/index.js";
import {
  describeRemoteTarget,
  isJstatdEndpoint,
  parseJstatdEndpoint,
  parseJmxUrl,
  probeJstatd,
  remoteTargetFromEndpoint,
} from "../remote.js";
import { PerfError } from "../../errors.js";

describe("remote endpoints", () => {
  it("parses jstatd endpoints in both forms", () => {
    expect(parseJstatdEndpoint("jstatd://db1:11999/4242")).toEqual({
      host: "db1",
      port: 11999,
      vmid: 4242,
    });
    expect(parseJstatdEndpoint("jstatd://db1/7")).toEqual({ host: "db1", port: 1099, vmid: 7 });
    expect(parseJstatdEndpoint("4242@localhost:11999")).toEqual({
      host: "localhost",
      port: 11999,
      vmid: 4242,
    });
    expect(() => parseJstatdEndpoint("jstatd://db1/nan")).toThrow(PerfError);
    expect(() => parseJstatdEndpoint("not-an-endpoint")).toThrow(PerfError);
  });

  it("classifies jstatd urls", () => {
    expect(isJstatdEndpoint("jstatd://db1/7")).toBe(true);
    expect(isJstatdEndpoint("4242@localhost")).toBe(true);
    expect(isJstatdEndpoint("service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi")).toBe(false);
    expect(isJstatdEndpoint(undefined)).toBe(false);
    expect(parseJmxUrl("service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi")).toEqual({
      host: "h",
      port: 9999,
    });
  });

  it("reports closed jstatd registries as unreachable", async () => {
    expect(await probeJstatd("127.0.0.1", 1, 2000)).toBe(false);
  });

  it("builds remote targets per scheme", () => {
    const ssh = remoteTargetFromEndpoint("ssh://ops@db1:2222", "jvm");
    expect(ssh.remote).toBe(true);
    expect(ssh.sshEndpoint).toBe("ssh://ops@db1:2222");
    const jstatd = remoteTargetFromEndpoint("jstatd://db1:11999/42", "jvm");
    expect(jstatd.jmxEndpoint).toBe("jstatd://db1:11999/42");
    const monitor = remoteTargetFromEndpoint("dotnet-monitor://db1", "dotnet");
    expect(monitor.runtime).toBe("dotnet");
    expect(monitor.dotnetMonitorEndpoint).toBe("http://db1:52323");
    expect(describeRemoteTarget(ssh).channel).toBe("ssh");
    expect(describeRemoteTarget(jstatd).channel).toBe("jmx");
    expect(describeRemoteTarget(monitor).channel).toBe("dotnet-monitor");
    expect(describeRemoteTarget({ pid: 1, runtime: "jvm", source: "pid" }).channel).toBe(
      "daemon",
    );
  });

  it("resolves ssh and jstatd endpoints without local port lookup", async () => {
    const resolver = new TargetResolver();
    const ssh = await resolver.byEndpoint("ssh://ops@db1");
    expect(ssh.remote).toBe(true);
    expect(ssh.sshEndpoint).toBe("ssh://ops@db1");
    const jstatd = await resolver.byEndpoint("jstatd://db1:11999/42");
    expect(jstatd.remote).toBe(true);
    expect(jstatd.jmxEndpoint).toBe("jstatd://db1:11999/42");
    const jmx = await resolver.byEndpoint("service:jmx:rmi:///jndi/rmi://db1:9999/jmxrmi");
    expect(jmx.remote).toBe(true);
    expect(jmx.runtime).toBe("jvm");
    expect(jmx.jmxEndpoint).toBe("service:jmx:rmi:///jndi/rmi://db1:9999/jmxrmi");
    expect(jmx.pprofEndpoint).toBeUndefined();
    const remote = await resolver.byEndpoint("http://192.0.2.10:6060/debug/pprof/");
    expect(remote.remote).toBe(true);
    expect(remote.pprofEndpoint).toBe("http://192.0.2.10:6060/debug/pprof/");
    const monitor = await resolver.byEndpoint("dotnet-monitor://db1");
    expect(monitor.runtime).toBe("dotnet");
    expect(monitor.dotnetMonitorEndpoint).toBe("http://db1:52323");
  });
});
