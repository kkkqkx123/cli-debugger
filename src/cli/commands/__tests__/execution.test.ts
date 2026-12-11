/**
 * Unit tests for execution CLI commands (src/cli/commands/execution.ts)
 *
 * The CLI context singleton is mocked so step/continue/pause dispatch is
 * exercised deterministically.
 */

import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockClient, mockContext } = vi.hoisted(() => {
  const mockClient = {
    stepInto: vi.fn(),
    stepOut: vi.fn(),
    stepOver: vi.fn(),
    resume: vi.fn(),
    suspend: vi.fn(),
    waitForEvent: vi.fn(),
    setBreakpoint: vi.fn(),
    removeBreakpoint: vi.fn(),
    threads: vi.fn(async () => []),
    stack: vi.fn(async () => []),
    locals: vi.fn(async () => []),
  };
  const mockContext = {
    outputMode: "text",
    requireClient: vi.fn(() => mockClient),
    resolveThreadId: vi.fn(async (threadId?: string) => threadId ?? "100"),
    emitAutoContext: vi.fn(async () => undefined),
    saveSessionState: vi.fn(async () => undefined),
    loadSessionState: vi.fn(async () => ({ activeThreadId: undefined, activeFrameIndex: 0 })),
    sessionManager: { getCurrentSessionId: vi.fn(() => "session-1") },
    daemonMode: false,
    daemonClient: null,
  };
  return { mockClient, mockContext };
});

vi.mock("../../context.js", () => ({ context: mockContext }));

const { registerExecutionCommands } = await import("../execution.js");

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerExecutionCommands(program);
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
  mockClient.stepOver.mockResolvedValue(undefined);
  mockClient.stepInto.mockResolvedValue(undefined);
  mockClient.stepOut.mockResolvedValue(undefined);
  mockClient.resume.mockResolvedValue(undefined);
  mockClient.suspend.mockResolvedValue(undefined);
  mockContext.requireClient.mockImplementation(() => mockClient);
  mockContext.resolveThreadId.mockImplementation(async (threadId?: string) => threadId ?? "100");
  mockContext.emitAutoContext.mockResolvedValue(undefined);
  mockContext.saveSessionState.mockResolvedValue(undefined);
});

function output(): string {
  return stdout.join("");
}

describe("step", () => {
  it("defaults to stepping over the active thread", async () => {
    await makeProgram().parseAsync(["step"], { from: "user" });
    expect(mockClient.stepOver).toHaveBeenCalledWith("100");
    expect(mockClient.stepInto).not.toHaveBeenCalled();
    expect(mockClient.stepOut).not.toHaveBeenCalled();
    expect(mockContext.emitAutoContext).toHaveBeenCalledWith("100");
  });

  it("steps into with an explicit thread id", async () => {
    await makeProgram().parseAsync(["step", "in", "42"], { from: "user" });
    expect(mockClient.stepInto).toHaveBeenCalledWith("42");
    expect(mockContext.emitAutoContext).toHaveBeenCalledWith("42");
  });

  it("steps out", async () => {
    await makeProgram().parseAsync(["step", "out", "42"], { from: "user" });
    expect(mockClient.stepOut).toHaveBeenCalledWith("42");
  });

  it("reports failures", async () => {
    mockClient.stepOver.mockRejectedValue(new Error("not suspended"));
    await makeProgram().parseAsync(["step"], { from: "user" });
    expect(output()).toContain("Step failed: not suspended");
  });

  it("rejects an unknown direction without stepping", async () => {
    await makeProgram().parseAsync(["step", "sideways"], { from: "user" });
    expect(mockClient.stepOver).not.toHaveBeenCalled();
    expect(mockClient.stepInto).not.toHaveBeenCalled();
    expect(mockClient.stepOut).not.toHaveBeenCalled();
    expect(output()).toContain("Invalid step direction 'sideways'");
  });
});

describe("continue", () => {
  it("resumes the active thread", async () => {
    await makeProgram().parseAsync(["continue"], { from: "user" });
    expect(mockClient.resume).toHaveBeenCalledWith("100");
    expect(mockContext.emitAutoContext).toHaveBeenCalledWith("100");
  });

  it("resumes an explicit thread id", async () => {
    await makeProgram().parseAsync(["continue", "77"], { from: "user" });
    expect(mockClient.resume).toHaveBeenCalledWith("77");
  });

  it("reports failures", async () => {
    mockClient.resume.mockRejectedValue(new Error("dead"));
    await makeProgram().parseAsync(["continue"], { from: "user" });
    expect(output()).toContain("Continue failed: dead");
  });

  it("rejects malformed --to locations", async () => {
    await makeProgram().parseAsync(["continue", "--to", "no-line-number"], { from: "user" });
    expect(output()).toContain("Invalid --to format");
    expect(mockClient.resume).not.toHaveBeenCalled();
  });

  it("runs to a location: sets a temp breakpoint, resumes, waits and removes it", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_tmp");
    mockClient.waitForEvent
      .mockResolvedValueOnce({ type: "paused", threadId: "55" }) // not a stop event yet
      .mockResolvedValueOnce({ type: "breakpoint", threadId: "55" });
    await makeProgram().parseAsync(["continue", "77", "--to", "App.java:42"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42");
    expect(mockClient.resume).toHaveBeenCalledWith("77");
    expect(mockClient.waitForEvent).toHaveBeenCalled();
    expect(mockClient.removeBreakpoint).toHaveBeenCalledWith("bp_tmp");
    expect(output()).toContain("Running to App.java:42...");
    expect(mockContext.saveSessionState).toHaveBeenCalledWith({ activeThreadId: "55" });
    expect(mockContext.emitAutoContext).toHaveBeenCalledWith("55");
  });

  it("passes an inline condition to the temporary breakpoint", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_cond");
    mockClient.waitForEvent.mockResolvedValue({ type: "breakpoint", threadId: "55" });
    await makeProgram().parseAsync(["continue", "--to", "App.java:42:i>1"], { from: "user" });
    expect(mockClient.setBreakpoint).toHaveBeenCalledWith("App.java:42", "i>1");
  });

  it("rejects an invalid --timeout before resuming", async () => {
    await makeProgram().parseAsync(["continue", "--to", "App.java:42", "--timeout", "0"], { from: "user" });
    expect(mockClient.resume).not.toHaveBeenCalled();
    expect(output()).toContain("--timeout must be a positive integer");
  });

  it("removes the temporary breakpoint even when waiting throws", async () => {
    mockClient.setBreakpoint.mockResolvedValue("bp_tmp");
    mockClient.waitForEvent.mockRejectedValue(new Error("socket died"));
    await makeProgram().parseAsync(["continue", "--to", "App.java:42"], { from: "user" });
    expect(mockClient.removeBreakpoint).toHaveBeenCalledWith("bp_tmp");
    expect(output()).toContain("Continue failed: socket died");
  });
});

describe("pause", () => {
  it("suspends the active thread", async () => {
    await makeProgram().parseAsync(["pause"], { from: "user" });
    expect(mockClient.suspend).toHaveBeenCalledWith("100");
    expect(output()).toContain("Program paused");
  });

  it("reports failures", async () => {
    mockClient.suspend.mockRejectedValue(new Error("nope"));
    await makeProgram().parseAsync(["pause"], { from: "user" });
    expect(output()).toContain("Pause failed: nope");
  });
});
