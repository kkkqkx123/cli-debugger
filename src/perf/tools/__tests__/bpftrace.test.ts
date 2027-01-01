import { describe, it, expect } from "vitest";
import { isBpftracePermissionError } from "../bpftrace.js";

describe("bpftrace helpers", () => {
  it("classifies permission/capability failures", () => {
    expect(isBpftracePermissionError("bpftrace: permission denied")).toBe(true);
    expect(isBpftracePermissionError("fail to load BPF: cap_bpf missing")).toBe(true);
    expect(isBpftracePermissionError("requires CAP_PERFMON")).toBe(true);
  });

  it("does not treat syntax errors as permission failures", () => {
    expect(isBpftracePermissionError("syntax error near unexpected token")).toBe(false);
    expect(isBpftracePermissionError("")).toBe(false);
  });
});
