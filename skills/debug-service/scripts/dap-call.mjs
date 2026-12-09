#!/usr/bin/env node

// Thin version-locked caller for the dap debugger.
//
// Resolves the executable (explicit argument, DAP_BIN environment, or the
// `dap` command on PATH) and forwards all remaining arguments unchanged.
// Never synthesizes an interpreter prefix: the resolved executable is
// spawned directly so the platform shim selects the runtime.
//
// Supported forms:
//   dap-call.mjs <dap-bin> <dap args...>
//   dap-call.mjs <dap-bin> -- <dap args...>
//   dap-call.mjs -- <dap args...>        (uses DAP_BIN, else `dap` on PATH)

import { spawn } from "node:child_process";

function fail(message) {
  process.stderr.write(`dap-call: ${message}\n`);
  process.exit(1);
}

const argv = process.argv.slice(2);

if (argv.length === 0) {
  fail("usage: dap-call.mjs [<dap-bin>|--] <dap args...>");
}

let bin;
let args;
if (argv[0] === "--") {
  bin = process.env["DAP_BIN"] || "dap";
  args = argv.slice(1);
} else {
  bin = argv[0];
  const rest = argv.slice(1);
  args = rest[0] === "--" ? rest.slice(1) : rest;
}

if (!bin) {
  fail("empty executable name");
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
