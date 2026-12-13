import { describe, it, expect } from "vitest";
import {
  getRegisteredProtocols,
  getRegisteredProtocolsWithMaturity,
  getProtocolMetadata,
  isExperimentalProtocol,
} from "../client.js";
import "../index.js";

describe("protocol registry", () => {
  it("registers built-in protocols when the protocol entry is imported", () => {
    const protocols = getRegisteredProtocols();
    expect(protocols).toContain("jdwp");
    expect(protocols).toContain("dlv");
    expect(protocols).toContain("lldb");
    expect(protocols).toContain("js-debug");
  });

  it("registers py-debug as an alias for debugpy", () => {
    const protocols = getRegisteredProtocols();
    expect(protocols).toContain("debugpy");
    expect(protocols).toContain("py-debug");
  });

  it("marks dotnet, ruby and php as experimental", () => {
    expect(isExperimentalProtocol("dotnet")).toBe(true);
    expect(isExperimentalProtocol("ruby")).toBe(true);
    expect(isExperimentalProtocol("php")).toBe(true);
    expect(getProtocolMetadata("dotnet").maturity).toBe("experimental");
  });

  it("treats stable protocols and unknown names as non-experimental", () => {
    expect(isExperimentalProtocol("jdwp")).toBe(false);
    expect(isExperimentalProtocol("dlv")).toBe(false);
    expect(isExperimentalProtocol("py-debug")).toBe(false);
    expect(isExperimentalProtocol("js-debug")).toBe(false);
    expect(isExperimentalProtocol("no-such-protocol")).toBe(false);
    expect(getProtocolMetadata("jdwp")).toEqual({});
    expect(getProtocolMetadata("no-such-protocol")).toEqual({});
  });

  it("lists all registered protocols with an explicit maturity", () => {
    const listed = getRegisteredProtocolsWithMaturity();
    const byName = new Map(listed.map((entry) => [entry.name, entry.maturity]));
    expect(byName.get("dotnet")).toBe("experimental");
    expect(byName.get("ruby")).toBe("experimental");
    expect(byName.get("php")).toBe("experimental");
    expect(byName.get("jdwp")).toBe("stable");
    expect(byName.get("js-debug")).toBe("stable");
    // Every listed protocol carries a concrete maturity value.
    for (const entry of listed) {
      expect(entry.maturity === "stable" || entry.maturity === "experimental").toBe(true);
    }
  });
});
