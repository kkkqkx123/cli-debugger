#!/usr/bin/env node

// Minimal liveness probe for the debug-service skill.
// Verifies the JS runtime, resolves the dap executable, and probes its
// machine-readable version endpoint (`dap version --json`, whose `version`
// field is an object, e.g. {"version":{"package":"0.1.0",...}}).
// It intentionally does NOT check per-protocol tools (JDK, Delve, debugpy,
// py-spy, perf, valgrind, ...) — see dap-setup's environment reference.
// Prints one verdict line per check and exits nonzero when any check fails.

import { execFile } from "node:child_process";

const MIN_NODE_MAJOR = 22;

function verdict(ok, name, detail) {
  process.stdout.write(`${ok ? "OK" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}\n`);
  return ok;
}

async function run(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, stdout: "", stderr: String((err && err.message) || err) });
        return;
      }
      resolve({ ok: true, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function main() {
  let ok = true;

  const major = Number(process.versions.node.split(".")[0]);
  ok = verdict(Number.isFinite(major) && major >= MIN_NODE_MAJOR, "node", process.version) && ok;

  const bin = process.env["DAP_BIN"] || "dap";
  // Default probe matches the `dap version --json` output: one JSON object on a
  // line whose `version` field is an object (e.g. {"version":{"package":...}}).
  // DAP_PROBE_ARGS overrides it.
  const probe = process.env["DAP_PROBE_ARGS"] || "version --json";
  const probeArgs = probe.match(/\S+/g) ?? [];
  const result = await run(bin, probeArgs);

  if (!result.ok) {
    ok = verdict(false, "dap", `cannot run ${bin}: ${result.stderr.slice(0, 200)}`) && ok;
  } else {
    let parsed = null;
    for (const line of result.stdout.split("\n")) {
      const text = line.trim();
      if (!text.startsWith("{")) {
        continue;
      }
      try {
        const value = JSON.parse(text);
        if (value && typeof value === "object" && "version" in value) {
          parsed = value.version;
          break;
        }
      } catch {
        continue;
      }
    }
    ok =
      verdict(parsed !== null, "dap-version", parsed ? JSON.stringify(parsed) : "no version object") &&
      ok;
  }

  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`check-env: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});