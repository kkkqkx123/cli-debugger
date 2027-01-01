import { describe, it, expect } from "vitest";
import { getRegisteredProtocols } from "../client.js";
import "../index.js";

describe("protocol registry", () => {
  it("registers built-in protocols when the protocol entry is imported", () => {
    const protocols = getRegisteredProtocols();
    expect(protocols).toContain("jdwp");
    expect(protocols).toContain("dlv");
    expect(protocols).toContain("lldb");
    expect(protocols).toContain("js-debug");
    expect(protocols).toContain("dotnet");
    expect(protocols).toContain("ruby");
    expect(protocols).toContain("php");
  });

  it("registers py-debug as canonical with debugpy kept as a deprecated alias", () => {
    const protocols = getRegisteredProtocols();
    expect(protocols).toContain("py-debug");
    expect(protocols).toContain("debugpy");
  });
});
