import { describe, expect, it } from "vitest";
import { parseLocation } from "../location.js";

describe("parseLocation", () => {
  it("parses a plain file:line location", () => {
    expect(parseLocation("App.java:42")).toEqual({
      fileLine: "App.java:42",
      line: 42,
    });
  });

  it("parses an inline condition", () => {
    expect(parseLocation("App.java:42:x>1")).toEqual({
      fileLine: "App.java:42",
      line: 42,
      condition: "x>1",
    });
  });

  it("keeps colons inside a condition", () => {
    expect(parseLocation("App.java:42:a:b")).toEqual({
      fileLine: "App.java:42",
      line: 42,
      condition: "a:b",
    });
  });

  it("keeps Windows drive letters out of the line field", () => {
    expect(parseLocation("C:\\src\\a.java:12")).toEqual({
      fileLine: "C:\\src\\a.java:12",
      line: 12,
    });
  });

  it("parses Windows paths with inline conditions", () => {
    expect(parseLocation("C:\\src\\a.java:12:i>1")).toEqual({
      fileLine: "C:\\src\\a.java:12",
      line: 12,
      condition: "i>1",
    });
  });

  it("parses a Windows path whose file name starts with a number", () => {
    expect(parseLocation("C:\\12:34")).toEqual({
      fileLine: "C:\\12:34",
      line: 34,
    });
  });

  it("returns non-line locations unchanged", () => {
    expect(parseLocation("exception")).toEqual({ fileLine: "exception" });
    expect(parseLocation("method-entry:com.example.App.run")).toEqual({
      fileLine: "method-entry:com.example.App.run",
    });
  });

  it("returns an empty input unchanged", () => {
    expect(parseLocation("")).toEqual({ fileLine: "" });
  });
});