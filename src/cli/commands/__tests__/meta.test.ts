import { describe, it, expect } from "vitest";
import { PROTOCOL_VERSION } from "../../../daemon/protocol.js";
import { PACKAGE_VERSION } from "../../../version.js";
import { buildVersionInfo } from "../meta.js";

describe("buildVersionInfo", () => {
  it("locks the machine-readable version envelope fields", () => {
    const info = buildVersionInfo();
    expect(Object.keys(info).sort()).toEqual(
      ["node", "package", "platform", "protocolVersion"].sort(),
    );
    expect(info.package).toBe(PACKAGE_VERSION);
    expect(info.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(typeof info.node).toBe("string");
    expect(typeof info.platform).toBe("string");
  });
});
