import { describe, it, expect } from "vitest";
import "../index.js";
import { runDoctor } from "../diagnostics/doctor.js";

describe("perf doctor", () => {
  it("reports platform and tool status without sampling", async () => {
    const report = await runDoctor({ platform: "linux", config: {} });
    expect(report.schemaVersion).toBe(1);
    expect(report.platform).toBe("linux");
    const platformCheck = report.checks.find((entry) => entry.name === "platform");
    expect(platformCheck?.status).toBe("ok");
    expect(Array.isArray(report.tools)).toBe(true);
    expect(report.tools.length).toBeGreaterThan(0);
  });

  it("fails on an unsupported platform", async () => {
    const report = await runDoctor({ platform: "sunos", config: {} });
    expect(report.checks[0]?.status).toBe("fail");
  });

  it("uses target runtime to select tools", async () => {
    const report = await runDoctor({
      platform: "linux",
      config: {},
      target: { pid: 1234, runtime: "jvm", source: "pid" },
    });
    expect(report.runtime).toBe("jvm");
    expect(report.target?.pid).toBe(1234);
    expect(report.tools.some((entry) => entry.name === "jstack")).toBe(true);
    const targetCheck = report.checks.find((entry) => entry.name === "target");
    expect(targetCheck?.status).toBe("ok");
  });

  it("warns when jdkHome is not configured for JVM targets", async () => {
    const report = await runDoctor({
      platform: "linux",
      config: {},
      target: { pid: 1234, runtime: "jvm", source: "pid" },
    });
    const jdkCheck = report.checks.find((entry) => entry.name === "jdkHome");
    expect(jdkCheck?.status).toBe("warn");
  });
});
