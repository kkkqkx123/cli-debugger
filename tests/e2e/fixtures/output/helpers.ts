/**
 * Output fixture helpers for renderer e2e
 *
 * Reads committed JSON fixtures without timestamps or home paths.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Directory holding the committed output fixtures */
export const OUTPUT_FIXTURE_DIR = here;

/** Load a fixture input by file name */
export function loadFixture(name: string): Record<string, unknown> {
  const raw = fs.readFileSync(path.join(here, name), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

/** Load the shared expected assertion data */
export function loadExpected(): Record<string, Record<string, string[]>> {
  const raw = fs.readFileSync(path.join(here, "expected.json"), "utf8");
  return JSON.parse(raw) as Record<string, Record<string, string[]>>;
}
