/**
 * Flame-graph rendering success path
 *
 * Covers the positive branch with an injected fake inferno renderer and
 * the real renderer when one is installed. Skips the real-renderer case
 * when neither inferno nor flamegraph.pl is on PATH.
 */

import { describe, expect, it, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findExecutable } from "../../capability.js";
import { renderFlamegraphSvg } from "../visualize.js";

const FOLDED = ["main;foo;bar 100", "main;foo;baz 50", "other 10"];
const createdFiles: string[] = [];

afterEach(async () => {
  for (const file of createdFiles.splice(0)) {
    await fs.unlink(file).catch(() => undefined);
    await fs.unlink(`${file}.folded`).catch(() => undefined);
  }
});

async function fakeInferno(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fake-inferno-"));
  const script = path.join(dir, "inferno");
  await fs.writeFile(
    script,
    [
      "#!/bin/sh",
      "out=\"\"",
      "prev=\"\"",
      "for arg in \"$@\"; do",
      "  if [ \"$prev\" = \"--output\" ]; then out=\"$arg\"; fi",
      "  prev=\"$arg\"",
      "done",
      "if [ -z \"$out\" ]; then echo \"missing --output\" >&2; exit 1; fi",
      "printf '<svg xmlns=\"http://www.w3.org/2000/svg\"><title>fake flame</title></svg>' > \"$out\"",
    ].join("\n"),
    { mode: 0o755 },
  );
  return script;
}

describe("flame-graph rendering success", () => {
  it("renders SVG through an injected renderer", async () => {
    const renderer = await fakeInferno();
    const outFile = path.join(os.tmpdir(), `flame-fake-${Date.now()}.svg`);
    createdFiles.push(outFile);
    const result = await renderFlamegraphSvg(FOLDED, {
      outFile,
      toolPaths: { inferno: renderer },
    });
    expect(result.tool).toBe("inferno");
    expect(result.file).toBe(outFile);
    expect(result.bytes).toBeGreaterThan(0);
    const svg = await fs.readFile(outFile, "utf8");
    expect(svg).toContain("<svg");
  });

  it("renders SVG with the installed renderer when available", async ({ skip }) => {
    const inferno = findExecutable("inferno");
    const flamegraph = findExecutable("flamegraph.pl");
    if (inferno === undefined && flamegraph === undefined) {
      skip();
      return;
    }
    const outFile = path.join(os.tmpdir(), `flame-real-${Date.now()}.svg`);
    createdFiles.push(outFile);
    const result = await renderFlamegraphSvg(FOLDED, { outFile });
    expect(result.bytes).toBeGreaterThan(0);
    const svg = await fs.readFile(result.file, "utf8");
    expect(svg).toContain("<svg");
  });
});
