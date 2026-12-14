/**
 * Unit tests for continuous profiling pushes (Pyroscope / Alloy)
 */

import { createServer, type Server } from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import { pushFoldedStacks, pushPprofFile, pushPyroscope } from "../observe/continuous.js";
import { PerfError } from "../errors.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

interface Captured {
  url: string;
  method?: string;
  contentType?: string;
  body: Buffer;
}

const box: { current?: Captured } = {};

function current(): Captured {
  if (box.current === undefined) {
    throw new Error("no request captured yet");
  }
  return box.current;
}
let status = 200;
let server: Server | undefined;
let baseUrl = "";

async function startStub(): Promise<void> {
  if (server !== undefined) {
    return;
  }
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      box.current = {
        url: req.url ?? "",
        method: req.method,
        contentType: Array.isArray(req.headers["content-type"])
          ? req.headers["content-type"][0]
          : req.headers["content-type"],
        body: Buffer.concat(chunks),
      };
      res.statusCode = status;
      res.end(status === 200 ? "ok" : "boom");
    });
  });
  await new Promise<void>((resolve) => {
    server?.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
}

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
});

describe("continuous pushes", () => {
  it("pushes folded stacks to a generic collector", async () => {
    await startStub();
    status = 200;
    box.current = undefined;
    const result = await pushFoldedStacks(["a;b 10", "a;c 5"], {
      url: `${baseUrl}/ingest`,
      name: "test.cpu",
    });
    expect(result.status).toBe(200);
    expect(current().method).toBe("POST");
    expect(current().url).toBe("/ingest");
    expect(current().body.toString("utf8")).toBe("a;b 10\na;c 5\n");
  });

  it("builds pyroscope ingest urls with labels and time range", async () => {
    await startStub();
    status = 200;
    box.current = undefined;
    await pushPyroscope(["a;b 10"], {
      serverAddress: baseUrl,
      appName: "myapp.cpu",
      labels: { host: "db1" },
      from: 1000,
      until: 1060,
    });
    expect(current().url).toContain("/ingest?");
    const parsed = new URL(current().url, baseUrl);
    expect(parsed.searchParams.get("name")).toBe('myapp.cpu{host="db1"}');
    expect(parsed.searchParams.get("from")).toBe("1000");
    expect(parsed.searchParams.get("until")).toBe("1060");
    expect(parsed.searchParams.get("format")).toBeNull();
  });

  it("pushes pprof files with the pprof format flag", async () => {
    await startStub();
    status = 200;
    box.current = undefined;
    const file = path.join(os.tmpdir(), `push-${Date.now()}.pprof`);
    await fs.writeFile(file, Buffer.from([0, 1, 2, 3]));
    try {
      await pushPprofFile(file, { serverAddress: baseUrl, appName: "myapp.cpu" });
    } finally {
      await fs.unlink(file).catch(() => undefined);
    }
    const parsed = new URL(current().url, baseUrl);
    expect(parsed.searchParams.get("format")).toBe("pprof");
    expect(current().body.length).toBe(4);
  });

  it("surfaces collector rejections with guidance", async () => {
    await startStub();
    status = 500;
    box.current = undefined;
    await expect(
      pushFoldedStacks(["a;b 10"], { url: `${baseUrl}/ingest`, name: "x" }),
    ).rejects.toThrow(PerfError);
    status = 200;
  });

  it("validates push inputs", async () => {
    await expect(pushFoldedStacks([], { url: "", name: "" })).rejects.toThrow(PerfError);
    await expect(pushFoldedStacks([""], { url: `${baseUrl}/x`, name: "x" })).rejects.toThrow(
      PerfError,
    );
    await expect(
      pushPyroscope([], { serverAddress: "", appName: "" }),
    ).rejects.toThrow(PerfError);
    await expect(
      pushPprofFile("/nonexistent-xyz.pprof", { serverAddress: baseUrl, appName: "x" }),
    ).rejects.toThrow(PerfError);
  });
});
