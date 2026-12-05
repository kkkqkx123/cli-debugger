/**
 * Unit tests for JMX JFR streaming (pure-JMX read path)
 *
 * Covers endpoint parsing, helper JSON mapping, JFR magic validation,
 * credential plumbing (env only, never config files). All tests are
 * deterministic: network and child processes are mocked or skipped.
 *
 * The live capture against a local JVM with only JMX open is an
 * INTEGRATION test: it only runs when DEBUGGER_JMX_LIVE=1 is exported
 * and a JDK is present. It is skipped by default so `npm test` and
 * `npm run test:coverage` stay deterministic (a spawned JVM interferes
 * with the v8 coverage report).
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn as spawnCheck } from "node:child_process";

function checkJavaAvailable(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const java = spawnCheck("java", ["-version"], { stdio: "pipe" });
    const javac = spawnCheck("javac", ["-version"], { stdio: "pipe" });
    let pending = 2;
    let okJava = false;
    let okJavac = false;
    const done = (): void => {
      pending -= 1;
      if (pending === 0) {
        resolve(okJava && okJavac);
      }
    };
    java.on("error", () => done());
    javac.on("error", () => done());
    java.on("close", (code) => {
      okJava = code === 0;
      done();
    });
    javac.on("close", (code) => {
      okJavac = code === 0;
      done();
    });
  });
}

interface LaunchedJVM {
  process: ChildProcess;
  pid: number;
}
import { PerfError } from "../../errors.js";
import { supportsJfrStreaming } from "../../runners/remote.js";
import { isJmxServiceUrl } from "../registry.js";
import { JMX_PASSWORD_ENV, JMX_USER_ENV, assertNoCredentialLeak, overheadFor, readJmxCredentials, sanitizeArgs } from "../../security.js";
import {
  hasJfrMagic,
  JFR_MAGIC,
  mapHelperError,
  parseHelperJsonLine,
  validateJfrPayload,
} from "../serialization.js";
import { parseJmxServiceUrl } from "../registry.js";
import { resolveJmxCredentials } from "../connection.js";

const JMX_PORT = 19998;

/**
 * Integration gate: the live JVM-based tests only run when explicitly
 * requested via DEBUGGER_JMX_LIVE=1. By default they are skipped so the
 * unit suite stays deterministic and the v8 coverage report is intact.
 */
const LIVE_ENABLED = process.env["DEBUGGER_JMX_LIVE"] === "1";

let jvm: LaunchedJVM | null = null;
let javaAvailable = false;
let jmxLaunched = false;

async function waitForPort(port: number, timeoutMs = 15000): Promise<boolean> {
  const { probeTcpEndpoint } = await import("../../runners/remote.js");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeTcpEndpoint("127.0.0.1", port, 1000)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

beforeAll(async () => {
  javaAvailable = await checkJavaAvailable();
  if (!javaAvailable || !LIVE_ENABLED) {
    return;
  }
  // Launch a JVM with ONLY JMX open (no JDWP): proves the no-Attach path.
  const proc = spawn(
    "java",
    [
      `-Dcom.sun.management.jmxremote.port=${JMX_PORT}`,
      "-Dcom.sun.management.jmxremote.authenticate=false",
      "-Dcom.sun.management.jmxremote.ssl=false",
      `-Dcom.sun.management.jmxremote.rmi.port=${JMX_PORT}`,
      "-cp",
      "tests/e2e/fixtures/java",
      "SimpleProgram",
    ],
    { stdio: "pipe" },
  );
  const pid = proc.pid ?? -1;
  jvm = { process: proc, pid };
  if (pid > 0 && (await waitForPort(JMX_PORT))) {
    jmxLaunched = true;
  }
});

afterAll(async () => {
  if (jvm !== null) {
    try {
      jvm.process.kill("SIGTERM");
    } catch {
      // Ignore
    }
    jvm = null;
  }
});

describe("jmx endpoint classification", () => {
  it("distinguishes JMX service urls from jstatd", () => {
    expect(isJmxServiceUrl("service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi")).toBe(true);
    expect(isJmxServiceUrl("jstatd://h/7")).toBe(false);
    expect(parseJmxServiceUrl("service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi")).toEqual({
      host: "h",
      port: 9999,
      url: "service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi",
    });
    expect(() => parseJmxServiceUrl("service:jmx:broken")).toThrow(PerfError);
  });

  it("routes only direct JMX urls to jfr-streaming", () => {
    expect(
      supportsJfrStreaming({ pid: 0, runtime: "jvm", source: "endpoint", remote: true, jmxEndpoint: "service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi" }),
    ).toBe(true);
    expect(
      supportsJfrStreaming({ pid: 0, runtime: "jvm", source: "endpoint", remote: true, jmxEndpoint: "jstatd://h/7" }),
    ).toBe(false);
  });
});

describe("jmx serialization subset", () => {
  it("validates the JFR magic fail-closed", () => {
    expect(hasJfrMagic(Buffer.concat([JFR_MAGIC, Buffer.alloc(64)]))).toBe(true);
    expect(hasJfrMagic(Buffer.from([0x00, 0x01, 0x02, 0x03]))).toBe(false);
    expect(() => validateJfrPayload(Buffer.alloc(10), "test")).toThrow(PerfError);
    expect(() => validateJfrPayload(Buffer.alloc(128, 0x41), "test")).toThrow(PerfError);
    expect(() => validateJfrPayload(Buffer.concat([JFR_MAGIC, Buffer.alloc(64)]), "test")).not.toThrow();
  });

  it("maps helper errors to additive codes", () => {
    expect(mapHelperError("JMX_JFR_UNREACHABLE", "refused").code).toBe("perf.jmx_unreachable");
    expect(mapHelperError("JMX_JFR_AUTH_FAILED", "denied").code).toBe("perf.jmx_auth_failed");
    expect(mapHelperError("JMX_JFR_UNSUPPORTED", "no FR").code).toBe("perf.jmx_unsupported");
    expect(() => parseHelperJsonLine("no json here", "probe")).toThrow(PerfError);
    expect(() => parseHelperJsonLine('{"error":"JMX_JFR_AUTH_FAILED","message":"bad"}', "probe")).toThrow(PerfError);
  });
});

describe("jmx fixture replay", () => {
  it("replays a real JMX-cloned recording through validation", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/jmx-stream.jfr", import.meta.url));
    const { validateJfrFile } = await import("../serialization.js");
    const checked = await validateJfrFile(fixture, "fixture");
    expect(checked.bytes).toBeGreaterThan(64);
    const bytes = await fs.readFile(fixture);
    expect(bytes.subarray(0, 4).toString("hex")).toBe("464c5200");
  });
});

describe("jmx credential safety", () => {
  it("reads credentials from env, never logs them", () => {
    const savedUser = process.env[JMX_USER_ENV];
    const savedPassword = process.env[JMX_PASSWORD_ENV];
    try {
      process.env[JMX_USER_ENV] = "monitorRole";
      process.env[JMX_PASSWORD_ENV] = "s3cret-pw";
      const resolved = resolveJmxCredentials({});
      expect(resolved.user).toBe("monitorRole");
      expect(resolved.password).toBe("s3cret-pw");
      expect(readJmxCredentials({}).password).toBe("s3cret-pw");
      const logged = sanitizeArgs(["--url", "service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi", "--password", "s3cret-pw"]).join(" ");
      expect(logged).not.toContain("s3cret-pw");
      expect(() => assertNoCredentialLeak("leak s3cret-pw here", { password: "s3cret-pw" })).toThrow(PerfError);
    } finally {
      if (savedUser === undefined) {
        delete process.env[JMX_USER_ENV];
      } else {
        process.env[JMX_USER_ENV] = savedUser;
      }
      if (savedPassword === undefined) {
        delete process.env[JMX_PASSWORD_ENV];
      } else {
        process.env[JMX_PASSWORD_ENV] = savedPassword;
      }
    }
  });

  it("ranks jmx-jfr-streaming as low overhead", () => {
    expect(overheadFor("jmx-jfr-streaming")).toBe("low");
  });

  it("refuses credentials from config files (env and CLI only)", async () => {
    const { PerfConfigSchema } = await import("../../../types/config.js");
    const parsed = PerfConfigSchema.parse({
      jmxUser: "monitorRole",
      jmxPassword: "s3cret-pw",
    } as unknown as Record<string, unknown>);
    expect((parsed as Record<string, unknown>)["jmxUser"]).toBeUndefined();
    expect((parsed as Record<string, unknown>)["jmxPassword"]).toBeUndefined();
    expect(JSON.stringify(parsed)).not.toContain("s3cret-pw");
  });
});

describe("jmx live streaming", () => {
  it("probes FlightRecorder without Attach", async ({ skip }) => {
    if (!LIVE_ENABLED || !javaAvailable || !jmxLaunched) {
      skip();
      return;
    }
    const { probeFlightRecorder } = await import("../connection.js");
    const probe = await probeFlightRecorder({
      url: `service:jmx:rmi:///jndi/rmi://127.0.0.1:${JMX_PORT}/jmxrmi`,
      timeout: 20000,
    });
    expect(probe.flightRecorder).toBe(true);
    expect(probe.configurations).toBeGreaterThan(0);
  }, 60000);

  it("captures JFR remotely and parses the summary", async ({ skip }) => {
    if (!LIVE_ENABLED || !javaAvailable || !jmxLaunched) {
      skip();
      return;
    }
    const { captureJfrRemote } = await import("../../tools/jfr.js");
    const summary = await captureJfrRemote({
      jmxUrl: `service:jmx:rmi:///jndi/rmi://127.0.0.1:${JMX_PORT}/jmxrmi`,
      settings: "profile",
      durationMs: 3000,
      timeout: 60000,
      outputDir: path.join(os.tmpdir(), `jmx-jfr-test-${process.pid}`),
    });
    expect(summary.file.endsWith(".jfr")).toBe(true);
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
    const stat = await fs.stat(summary.file);
    expect(stat.size).toBeGreaterThan(64);
  }, 90000);

  it("rejects unreachable registries with guidance", async () => {
    const { probeFlightRecorder } = await import("../connection.js");
    await expect(
      probeFlightRecorder({ url: "service:jmx:rmi:///jndi/rmi://127.0.0.1:1/jmxrmi", timeout: 2000 }),
    ).rejects.toThrow(PerfError);
  });

  it("rejects jstatd urls for JFR streaming", async () => {
    const { captureJfrRemote } = await import("../../tools/jfr.js");
    await expect(captureJfrRemote({ jmxUrl: "jstatd://127.0.0.1:1099/7" })).rejects.toThrow(PerfError);
  });
});
