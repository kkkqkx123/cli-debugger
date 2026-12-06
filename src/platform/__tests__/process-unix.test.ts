/**
 * Unit tests for platform process discovery (src/platform/)
 *
 * child_process.exec is mocked so ps/lsof/netstat parsing is exercised
 * deterministically without host tooling.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));

vi.mock("node:child_process", () => ({
  exec: execMock,
  default: { exec: execMock },
}));

const { UnixProcessDiscoverer } = await import("../process-unix.js");
const { OtherProcessDiscoverer } = await import("../process-other.js");
const { getProcessDiscoverer, containsCaseInsensitive, parsePid } = await import("../process.js");

// procfs/lsof/netstat parsing is exercised via the mocked exec; the two
// platform-sensitive cases below are unix-only behavior.
const IS_UNIX = process.platform !== "win32";

const PS_HEADER = "  PID COMM COMMAND\n";

/** Wire the mocked exec to a scripted response table */
function scriptExec(handler: (cmd: string) => { stdout?: string; error?: string }): void {
  execMock.mockImplementation(
    (cmd: string, cb: (err: Error | null, out: { stdout: string }) => void) => {
      const result = handler(cmd);
      if (result.error !== undefined) {
        cb(new Error(result.error), { stdout: "" });
      } else {
        cb(null, { stdout: result.stdout ?? "" });
      }
      return undefined as never;
    },
  );
}

beforeEach(() => {
  execMock.mockReset();
});

describe("containsCaseInsensitive", () => {
  it("matches ignoring case", () => {
    expect(containsCaseInsensitive("Node.js", "node")).toBe(true);
    expect(containsCaseInsensitive("JAVA-APP", "java")).toBe(true);
    expect(containsCaseInsensitive("python", "PYTHON")).toBe(true);
  });
  it("returns false when the substring is absent", () => {
    expect(containsCaseInsensitive("node", "java")).toBe(false);
    expect(containsCaseInsensitive("", "java")).toBe(false);
  });
});

describe("parsePid", () => {
  it("parses valid integers with surrounding whitespace", () => {
    expect(parsePid("123")).toBe(123);
    expect(parsePid(" 456 ")).toBe(456);
  });
  it("stops at the first non-digit (parseInt semantics)", () => {
    expect(parsePid("12x")).toBe(12);
  });
  it("returns null for non-numeric input", () => {
    expect(parsePid("abc")).toBeNull();
    expect(parsePid("")).toBeNull();
  });
});

describe("getProcessDiscoverer", () => {
  it.skipIf(!IS_UNIX)("returns a cached discoverer for the current platform", () => {
    const first = getProcessDiscoverer();
    const second = getProcessDiscoverer();
    expect(second).toBe(first);
    expect(first).toBeInstanceOf(UnixProcessDiscoverer);
  });
});

describe("UnixProcessDiscoverer.findProcesses", () => {
  it("parses ps output rows and skips malformed lines", async () => {
    scriptExec((cmd) => {
      expect(cmd).toContain("ps -e -o pid,comm,args");
      return {
        stdout: PS_HEADER + "  100 node  node server.js\n\nbroken-line-no-pid\n  200 java  java -jar app.jar\n",
      };
    });
    const d = new UnixProcessDiscoverer();
    const processes = await d.findProcesses();
    expect(processes).toEqual([
      { pid: 100, name: "node", command: "node server.js" },
      { pid: 200, name: "java", command: "java -jar app.jar" },
    ]);
  });

  it("omits the command when empty", async () => {
    scriptExec(() => ({ stdout: PS_HEADER + "   42 sleep \n" }));
    const processes = await new UnixProcessDiscoverer().findProcesses();
    expect(processes).toEqual([{ pid: 42, name: "sleep" }]);
  });

  it("returns an empty list when ps fails", async () => {
    scriptExec(() => ({ error: "ps not found" }));
    await expect(new UnixProcessDiscoverer().findProcesses()).resolves.toEqual([]);
  });
});

describe("UnixProcessDiscoverer.findProcessByName", () => {
  it("filters case-insensitively by name", async () => {
    scriptExec(() => ({
      stdout: PS_HEADER + "  100 node  node a.js\n  200 NODE  node b.js\n  300 java  java -jar x\n",
    }));
    const matches = await new UnixProcessDiscoverer().findProcessByName("Node");
    expect(matches.map((p) => p.name)).toEqual(["node", "NODE"]);
  });
});

describe("UnixProcessDiscoverer.findProcessByPort", () => {
  it("resolves via lsof then a ps -p lookup", async () => {
    scriptExec((cmd) => {
      if (cmd.startsWith("lsof -i :")) {
        return { stdout: "4242\n" };
      }
      if (cmd.startsWith("ps -p 4242")) {
        return { stdout: PS_HEADER + " 4242 node node server.js\n" };
      }
      return { error: "unexpected command" };
    });
    const found = await new UnixProcessDiscoverer().findProcessByPort(9229);
    expect(found).toEqual({ pid: 4242, name: "node", command: "node server.js" });
  });

  it("falls back to netstat/ss output when lsof fails", async () => {
    scriptExec((cmd) => {
      if (cmd.startsWith("lsof")) {
        return { error: "no lsof" };
      }
      if (cmd.startsWith("netstat")) {
        return { stdout: "tcp 0 0 0.0.0.0:9229 0.0.0.0:* LISTEN 777/node\n" };
      }
      if (cmd.startsWith("ps -p 777")) {
        return { stdout: PS_HEADER + "  777 node node server.js\n" };
      }
      return { error: "unexpected command" };
    });
    const found = await new UnixProcessDiscoverer().findProcessByPort(9229);
    expect(found?.pid).toBe(777);
    expect(found?.name).toBe("node");
  });

  it("returns null when neither lsof nor netstat find the port", async () => {
    scriptExec((cmd) => {
      if (cmd.startsWith("lsof")) return { error: "no lsof" };
      if (cmd.startsWith("netstat")) return { stdout: "no matching lines\n" };
      return { error: "unexpected" };
    });
    await expect(new UnixProcessDiscoverer().findProcessByPort(9999)).resolves.toBeNull();
  });

  it("ignores a non-numeric lsof output", async () => {
    scriptExec((cmd) => {
      if (cmd.startsWith("lsof")) return { stdout: "not-a-pid\n" };
      if (cmd.startsWith("netstat")) return { stdout: "" };
      return { error: "unexpected" };
    });
    await expect(new UnixProcessDiscoverer().findProcessByPort(9229)).resolves.toBeNull();
  });
});

describe("UnixProcessDiscoverer.isPortInUse", () => {
  it("is true when lsof reports listeners", async () => {
    scriptExec(() => ({ stdout: "COMMAND PID USER FD TYPE\n" }));
    await expect(new UnixProcessDiscoverer().isPortInUse(9229)).resolves.toBe(true);
  });

  it("is false when lsof is unavailable", async () => {
    scriptExec(() => ({ error: "no lsof" }));
    await expect(new UnixProcessDiscoverer().isPortInUse(9229)).resolves.toBe(false);
  });
});

describe("OtherProcessDiscoverer", () => {
  it("returns empty results for unsupported discovery", async () => {
    const d = new OtherProcessDiscoverer();
    await expect(d.findProcesses()).resolves.toEqual([]);
    await expect(d.findProcessByPort(8080)).resolves.toBeNull();
    await expect(d.findProcessByName("node")).resolves.toEqual([]);
  });

  it.skipIf(!IS_UNIX)("detects an occupied port via the net module", async () => {
    const net = await import("node:net");
    const d = new OtherProcessDiscoverer();
    const port = await new Promise<number>((resolve) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port));
    });
    try {
      await expect(d.isPortInUse(port)).resolves.toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        const srv = net.createServer();
        // Close probe: connecting server no longer holds the port
        void srv;
        resolve();
      });
    }
  });

  it("detects a free port", async () => {
    const d = new OtherProcessDiscoverer();
    await expect(d.isPortInUse(0)).resolves.toBe(false);
  });
});
