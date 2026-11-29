/**
 * JavaScript program with an uncaught exception for E2E debugging tests.
 *
 * Usage:
 *   node --inspect=9229 exceptions_app.js
 */

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log("JS exceptions_app started");

  // Attach window: let the debugger connect and enable exception
  // breakpoints before the exception fires.
  await sleep(2000);

  console.log("About to throw an uncaught exception");
  throw new Error("boom: uncaught exception");
}

main();
