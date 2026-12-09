/**
 * Fixture process-tree stop-mode tests
 *
 * Locks the wrapper-process contract without any language toolchain:
 * signaling must drain the whole tree (`go run` / `dlv debug` supervise
 * a child), never just the wrapper pid.
 */

import { describe, expect, it } from "vitest";
import { spawnGrouped, stopTree } from "./process-tree.js";

const sleeper = (): ReturnType<typeof spawnGrouped> =>
  spawnGrouped(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });

describe("process-tree fixture helpers", () => {
  it("stops a grouped process without orphans", async () => {
    const child = sleeper();
    const pid = child.pid;
    expect(pid).toBeDefined();
    await stopTree(child);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(() => process.kill(pid!, 0)).toThrow();
  });

  it("is a no-op for null or already-exited processes", async () => {
    await stopTree(null);
    await stopTree(undefined);
    const child = sleeper();
    await stopTree(child);
    await stopTree(child);
  });

  it.runIf(process.platform !== "win32")(
    "signals the whole tree, not just the wrapper pid",
    async () => {
      const wrapper = spawnGrouped("sh", ["-c", "sleep 30 & wait"], {
        stdio: "ignore",
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await stopTree(wrapper);
      expect(() => process.kill(-wrapper.pid!, 0)).toThrow();
    },
  );

  it.runIf(process.platform !== "win32")(
    "documents the wrapper-only kill orphan",
    async () => {
      // A node wrapper supervises `sleep` the way `go run` supervises its
      // fixture: node never forwards signals to children.
      const wrapper = spawnGrouped(
        process.execPath,
        [
          "-e",
          "require('child_process').spawn('sleep',['30'],{stdio:'ignore'});setInterval(()=>{},1000)",
        ],
        { stdio: "ignore" },
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Old behavior: signal only the wrapper pid.
      try {
        wrapper.kill("SIGTERM");
      } catch {
        // Ignore
      }
      await new Promise<void>((resolve) => {
        wrapper.once("close", () => resolve());
        wrapper.once("error", () => resolve());
        setTimeout(() => resolve(), 2000);
      });
      // The wrapper is gone but its `sleep` child survives in the group.
      expect(() => process.kill(-wrapper.pid!, 0)).not.toThrow();
      try {
        process.kill(-wrapper.pid!, "SIGKILL");
      } catch {
        // Already gone
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(() => process.kill(-wrapper.pid!, 0)).toThrow();
    },
  );
});
