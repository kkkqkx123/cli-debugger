/**
 * Simple JavaScript program for E2E debugging tests.
 *
 * Usage:
 *   node --inspect=9229 simple_app.js
 *
 * The entry sleep gives the debugger a window to attach and configure
 * breakpoints before the interesting code runs.
 */

function add(a, b) {
  const result = a + b;
  return result;
}

function multiply(a, b) {
  const result = a * b;
  return result;
}

function processData(data) {
  const total = data.reduce((sum, n) => sum + n, 0);
  const count = data.length;
  const avg = count > 0 ? total / count : 0;
  return { total, count, average: avg };
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log("JS simple_app started");

  // Attach window: let the debugger connect and set breakpoints
  await sleep(3000);

  // Basic operations
  const x = 10;
  const y = 20;
  const s = add(x, y);
  console.log(`add(${x}, ${y}) = ${s}`);

  // More complex data
  const values = [1, 2, 3, 4, 5];
  const result = processData(values);
  console.log(`processData result:`, result);

  const p = multiply(x, y);
  console.log(`multiply(${x}, ${y}) = ${p}`);

  // Keep running for a while so the debugger can inspect
  await sleep(5000);
  console.log("JS simple_app finished");
}

main();
