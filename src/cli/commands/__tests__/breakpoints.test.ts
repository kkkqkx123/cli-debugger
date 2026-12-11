/**
 * Unit tests for breakpoint CLI commands (src/cli/commands/breakpoints.ts)
 *
 * The CLI context singleton is mocked so commands are exercised purely
 * through the commander dispatch and their output.
 */

import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockClient, mockSessionManager, mockContext } = vi.hoisted(() => {
  const mockClient = {
    breakpoints: vi.fn(),
    setBreakpoint: vi.fn(),
    removeBreakpoint: vi.fn(),
    clearBreakpoints: vi.fn(),
    threads: vi.fn(async () => []),
    stack: vi.fn(async () => []),
    locals: vi.fn(async () => []),
  };
  const mockSessionManager = {
    getCurrentSessionId: vi.fn(() => "session-1"),
    getCurrentSession: vi.fn(() => undefined),
    enableBreakpoint: vi.fn(),
    disableBreakpoint: vi.fn(),
  };
  const mockContext = {
    outputMode: "text",
    requireClient: vi.fn(() => mockClient),
    emitAutoContext: vi.fn(async () => undefined),
    saveSessionState: vi.fn(async () => undefined),
    loadSessionState: vi.fn(async () => ({ activeThreadId: undefined, activeFrameIndex: 0 })),
    currentSourceMap: vi.fn(() => undefined),
    sessionManager: mockSessionManager,
  };
  return { mockClient, mockSessionManager, mockContext };
});

vi.mock("../../context.js", () => ({ context: mockContext }));

const { registerBreakpointCommands } = await import("../breakpoints.js");

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerBreakpointCommands(program);
  return program;
}

let stdout: string[] = [];
let writeSpies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
  vi.resetAllMocks();
  stdout = [];
  writeSpies.forEach((s) => s.mockRestore());
  writeSpies = [
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdout.push(String(chunk));
      return true;
    }) as never),
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stdout.push(String(chunk));
      return true;
    }) as never),
  ];
  mockClient.removeBreakpoint.mockResolvedValue(undefined);
  mockClient.clearBreakpoints.mockResolvedValue(undefined);
  mockContext.requireClient.mockImplementation(() => mockClient);
  mockContext.emitAutoContext.mockResolvedValue(undefined);
});

function output(): string {
  return stdout.join("");
}

describe("break list", () => {
  it("prints a message when no breakpoints exist", async () => {
    mockClient.breakpoints.mockResolvedValue([]);
    await makeProgram().parseAsync(["break", "list"], { from: "user" });
    expect(output()).toContain("No breakpoints set");
  });

  it("renders breakpoints as a table", async () => {
    mockClient.breakpoints.mockResolvedValue([
      { id: "bp_1", location: "App.java:42", enabled: true, hitCount: 2, condition: "x > 1" },
    ]);
    await makeProgram().parseAsync(["break", "list"], { from: "user" });
    const text = output();
    expect(text).toContain("bp_1");
    expect(text).toContain("App.java:42");
    expect(text).toContain("2");
    expect(text).toContain("x > 1");
  });

  it("reports failures from the client", async () => {
    mockClient.breakpoints.mockRejectedValue(new Error("boom"));
    await makeProgram().parseAsync(["break", "list"], { from: "user" });
    expect(output()).toContain("List breakpoints failed: boom");
  });
});

describe("break add", () => {
  it("adds a plain file:line breakpoint", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_1");
    await makeProgram().parseAsync(["break", "add", "App.java:42"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42", undefined, "line", undefined);
    expect(output()).toContain("Breakpoint bp_1 set at App.java:42");
    expect(mockContext.emitAutoContext).toHaveBeenCalled();
  });

  it("parses inline conditions from file:line:condition", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_2");
    await makeProgram().parseAsync(["break", "add", "App.java:42:x>1"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42", "x>1", "line", undefined);
  });

  it("keeps the line number for Windows paths", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_win");
    await makeProgram().parseAsync(["break", "add", "C:\\src\\a.java:12"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("C:\\src\\a.java:12", undefined, "line", undefined);
  });

  it("parses Windows paths with inline conditions", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_win_cond");
    await makeProgram().parseAsync(["break", "add", "C:\\src\\a.java:12:i>1"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("C:\\src\\a.java:12", "i>1", "line", undefined);
  });

  it("rejects a location without a file path", async () => {
    await makeProgram().parseAsync(["break", "add", ":12"], { from: "user" });
    expect(mockClient.setBreakpoint).not.toHaveBeenCalled();
    expect(output()).toContain("must include a file path");
  });

  it("rejects an unknown breakpoint type", async () => {
    await makeProgram().parseAsync(["break", "add", "App.java:42", "--type", "bogus"], { from: "user" });
    expect(mockClient.setBreakpoint).not.toHaveBeenCalled();
    expect(output()).toContain("Invalid breakpoint type 'bogus'");
  });

  it("joins multi-colon conditions back together", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_3");
    await makeProgram().parseAsync(["break", "add", "App.java:42:a:b"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42", "a:b", "line", undefined);
  });

  it("the --condition option overrides the inline form", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_4");
    await makeProgram().parseAsync(
      ["break", "add", "App.java:42:inline", "--condition", "override"],
      { from: "user" },
    );
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42", "override", "line", undefined);
  });

  it("forwards the --type option", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_5");
    await makeProgram().parseAsync(["break", "add", "App.java:42", "--type", "exception"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42", undefined, "exception", undefined);
  });

  it("forwards a valid --hit-count", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_6");
    await makeProgram().parseAsync(["break", "add", "App.java:42", "--hit-count", "3"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42", undefined, "line", 3);
  });

  it("rejects a non-positive --hit-count", async () => {
    await makeProgram().parseAsync(["break", "add", "App.java:42", "--hit-count", "0"], { from: "user" });
    expect(mockClient.setBreakpoint).not.toHaveBeenCalled();
    expect(output()).toContain("--hit-count must be a positive integer");
  });

  it("reports failures from setBreakpoint", async () => {
    mockClient.setBreakpoint.mockRejectedValue(new Error("not found"));
    await makeProgram().parseAsync(["break", "add", "App.java:99"], { from: "user" });
    expect(output()).toContain("Add breakpoint failed: not found");
  });
});

describe("break remove/clear/enable/disable", () => {
  it("removes a breakpoint by id", async () => {
    await makeProgram().parseAsync(["break", "remove", "bp_1"], { from: "user" });
    expect(mockClient.removeBreakpoint).toHaveBeenCalledWith("bp_1");
    expect(output()).toContain("Breakpoint bp_1 removed");
  });

  it("reports removal failures", async () => {
    mockClient.removeBreakpoint.mockRejectedValue(new Error("gone"));
    await makeProgram().parseAsync(["break", "rm", "bp_1"], { from: "user" });
    expect(output()).toContain("Remove breakpoint failed: gone");
  });

  it("clears all breakpoints", async () => {
    await makeProgram().parseAsync(["break", "clear"], { from: "user" });
    expect(mockClient.clearBreakpoints).toHaveBeenCalled();
    expect(output()).toContain("All breakpoints cleared");
  });

  it("enables a breakpoint via the session manager", async () => {
    await makeProgram().parseAsync(["break", "enable", "bp_1"], { from: "user" });
    expect(mockSessionManager.enableBreakpoint).toHaveBeenCalledWith("bp_1", "session-1");
    expect(output()).toContain("Breakpoint bp_1 enabled");
  });

  it("disables a breakpoint via the session manager", async () => {
    await makeProgram().parseAsync(["break", "disable", "bp_1"], { from: "user" });
    expect(mockSessionManager.disableBreakpoint).toHaveBeenCalledWith("bp_1", "session-1");
    expect(output()).toContain("Breakpoint bp_1 disabled");
  });
});
