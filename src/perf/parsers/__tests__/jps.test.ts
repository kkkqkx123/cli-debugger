/**
 * Tests for jps output parsing
 */

import { describe, expect, it } from "vitest";
import { parseJps, parseJpsStrict } from "../jvm/jps.js";
import { PerfError } from "../../errors.js";

describe("parseJps", () => {
  it("parses plain jps -l output", () => {
    const output = "1234 SimpleProgram\n5678 jdk.jcmd/sun.tools.jps.Jps\n";
    const result = parseJps(output);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ pid: 1234, mainClass: "SimpleProgram" });
    expect(result[1]).toMatchObject({
      pid: 5678,
      mainClass: "jdk.jcmd/sun.tools.jps.Jps",
    });
  });

  it("parses jps -l -v output keeping JVM flags as args", () => {
    const output =
      "88204 SimpleProgram\n" +
      "60118 jdk.jcmd/sun.tools.jps.Jps -Dapplication.home=/usr/lib/jvm/java-21-openjdk -Xms8m\n";
    const result = parseJps(output);
    expect(result).toHaveLength(2);
    expect(result[1]?.args).toEqual([
      "-Dapplication.home=/usr/lib/jvm/java-21-openjdk",
      "-Xms8m",
    ]);
  });

  it("skips blank and malformed lines", () => {
    const output = "\n1234 App\nnot-a-process\n\n5678 Other\n";
    const result = parseJps(output);
    expect(result.map((entry) => entry.pid)).toEqual([1234, 5678]);
  });

  it("returns an empty list for empty output", () => {
    expect(parseJps("")).toEqual([]);
    expect(parseJps("   \n")).toEqual([]);
  });

  it("strict parsing fails when no process lines exist", () => {
    expect(() => parseJpsStrict("garbage line\nanother one")).toThrow(
      PerfError,
    );
  });
});
