/**
 * PerfConfigBuilder setter coverage
 *
 * The builder is a thin fluent wrapper over PerfConfigSchema; each setter
 * must land in the built configuration and preset merging must keep
 * explicitly-set values over preset defaults.
 */

import { describe, it, expect } from "vitest";
import { PerfConfigBuilder } from "../config.js";

describe("PerfConfigBuilder setters", () => {
  it("applies every tool and endpoint override", () => {
    const config = PerfConfigBuilder.create()
      .toolPaths({ perf: "/usr/bin/perf" })
      .jdkHome("/opt/jdk")
      .goPprofEndpoint("http://127.0.0.1:6060/debug/pprof/")
      .nodeInspectorPort(9230)
      .jmxEndpoint("service:jmx:rmi:///jndi/rmi://h:1099/jmxrmi")
      .dotnetMonitorEndpoint("http://127.0.0.1:52323")
      .debuginfodUrl("https://debuginfod.example")
      .rubySampler("stackprof")
      .build();

    expect(config.toolPaths).toEqual({ perf: "/usr/bin/perf" });
    expect(config.jdkHome).toBe("/opt/jdk");
    expect(config.goPprofEndpoint).toBe("http://127.0.0.1:6060/debug/pprof/");
    expect(config.nodeInspectorPort).toBe(9230);
    expect(config.jmxEndpoint).toBe("service:jmx:rmi:///jndi/rmi://h:1099/jmxrmi");
    expect(config.dotnetMonitorEndpoint).toBe("http://127.0.0.1:52323");
    expect(config.debuginfodUrl).toBe("https://debuginfod.example");
    expect(config.rubySampler).toBe("stackprof");
  });

  it("applies timing, storage and safety overrides", () => {
    const config = PerfConfigBuilder.create()
      .timeout(1234)
      .sampleInterval(250)
      .outputDir("/tmp/out")
      .storageDir("/tmp/store")
      .allowDestructive()
      .maxOutputBytes(1024)
      .keepArtifacts()
      .redact(false)
      .useDaemon(false)
      .build();

    expect(config.timeout).toBe(1234);
    expect(config.sampleInterval).toBe(250);
    expect(config.outputDir).toBe("/tmp/out");
    expect(config.storageDir).toBe("/tmp/store");
    expect(config.allowDestructive).toBe(true);
    expect(config.maxOutputBytes).toBe(1024);
    expect(config.keepArtifacts).toBe(true);
    expect(config.redact).toBe(false);
    expect(config.useDaemon).toBe(false);
  });

  it("supports disabling boolean flags explicitly", () => {
    const config = PerfConfigBuilder.create().allowDestructive(false).keepArtifacts(false).build();
    expect(config.allowDestructive).toBe(false);
    expect(config.keepArtifacts).toBe(false);
  });

  it("replaces the whole toolPaths map when set directly", () => {
    const config = PerfConfigBuilder.create()
      .toolPath("perf", "/old/perf")
      .toolPaths({ jstack: "/opt/jdk/jstack" })
      .build();
    expect(config.toolPaths).toEqual({ jstack: "/opt/jdk/jstack" });
  });

  it("keeps explicit values when a preset is applied afterwards", () => {
    const config = PerfConfigBuilder.create().timeout(1234).preset("jvm").build();
    expect(config.timeout).toBe(1234);
    expect(config.allowDestructive).toBe(false);
  });

  it("lets preset values fill unset fields", () => {
    const config = PerfConfigBuilder.create().preset("node").build();
    expect(config.nodeInspectorPort).toBe(9229);
  });

  it("rejects an unknown ruby sampler at build time", () => {
    expect(() =>
      // Cast needed: the builder type only accepts valid samplers.
      (PerfConfigBuilder.create() as unknown as { rubySampler(s: string): PerfConfigBuilder })
        .rubySampler("bogus")
        .build(),
    ).toThrow();
  });
});
