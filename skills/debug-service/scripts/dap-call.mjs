#!/usr/bin/env node

// Thin version-locked caller for the dap debugger.
//
// Resolves the executable (explicit argument, DAP_BIN environment, or the
// `dap` command on PATH) and forwards all remaining arguments unchanged.
// Never synthesizes an interpreter prefix: the resolved executable is
// spawned directly so the platform shim selects the runtime.

import { spawn } from "node:child_process";

const explicit = process.argv[2];
const dashdash = process.argv.indexOf("--");

function fail(message) {
  process.stderr.write(`dap-call: ${message}\n`);
  process.exit(1);
}

if (!explicit || explicit === "--" || dashdash === 2) {
  fail("usage: dap-call.mjs [<dap-bin>|--] <dap args...>");
}

let bin;
let args;
if (explicit === "--") {
  bin = process.env["DAP_BIN"] || "dap";
  args = process.argv.slice(3);
} else {
  bin = explicit;
  args = process.argv.slice(3);
  if (args[0] === "--") {
    args = args.slice(1);
  }
}

if (args.length === 0) {
  fail("no dap arguments given");
}

const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on("error", (err) => fail(`cannot execute ${bin}: ${err.message}`));
child.on("close", (code, signal) => {
  if (signal) {
    fail(`terminated by ${signal}`);
  }
  process.exit(code ?? 1);
});
