/**
 * Native symbol helpers
 *
 * Unknown-frame ratios, address extraction and binary validation.
 */

import type { CpuProfile } from "../../types/index.js";

export const ADDRESS_PATTERN = /^0x[0-9a-fA-F]+$/;
const ADDRESS_GLOBAL = /0x[0-9a-fA-F]+/g;
const UNKNOWN_PATTERN = /unknown|\[unknown\]|0x[0-9a-fA-F]+/i;
const JIT_PATTERN = /jit|\[anon|\(anon|<<jit>>/i;
const SHELL_META = /[;|&$`!*?~#(){}[\]<>\n\r\0]/;

export function isUnknownSymbol(symbol: string): boolean {
  return UNKNOWN_PATTERN.test(symbol);
}

/** Unknown-frame ratio of a sampled CPU profile (0..1) */
export function unknownRatioOfProfile(profile: CpuProfile): number {
  if (profile.sampleCount <= 0) {
    return 0;
  }
  const unknownSamples = profile.hotSpots
    .filter((entry) => isUnknownSymbol(entry.symbol))
    .reduce(
      (sum, entry) =>
        sum + Math.round((entry.percentage / 100) * profile.sampleCount),
      0,
    );
  return unknownSamples / profile.sampleCount;
}

/** Collect unique hex addresses from folded stacks and hotspot symbols */
export function extractAddressesFromProfile(profile: CpuProfile): string[] {
  const seen = new Set<string>();
  const collect = (text: string): void => {
    const matches = text.match(ADDRESS_GLOBAL);
    if (matches === null) {
      return;
    }
    for (const match of matches) {
      if (ADDRESS_PATTERN.test(match)) {
        seen.add(match.toLowerCase());
      }
    }
  };
  for (const line of profile.foldedStacks) {
    collect(line);
  }
  for (const entry of profile.hotSpots) {
    collect(entry.symbol);
  }
  return [...seen];
}

/** Count folded-stack lines that look like JIT / generated code */
export function countJitFrames(foldedStacks: string[]): number {
  // The alternatives carry no spaces or semicolons, so testing the whole
  // stack at once matches testing each frame: no match can span a frame
  // boundary. This skips per-line split plus join allocations.
  let count = 0;
  for (const line of foldedStacks) {
    const separator = line.lastIndexOf(" ");
    const stack = separator === -1 ? line : line.slice(0, separator);
    if (JIT_PATTERN.test(stack === "" ? line : stack)) {
      count += 1;
    }
  }
  return count;
}

/** Reject shell metacharacters in external address inputs */
export function validateSymbolAddress(address: string): void {
  if (!ADDRESS_PATTERN.test(address)) {
    throw new Error(`Invalid symbol address: '${address}'`);
  }
}

/** Reject shell metacharacters in binary paths without guessing existence */
export function validateBinaryPath(binary: string): void {
  if (binary.trim() === "" || SHELL_META.test(binary) || binary.length > 4096) {
    throw new Error(`Invalid binary path: '${binary}'`);
  }
}
