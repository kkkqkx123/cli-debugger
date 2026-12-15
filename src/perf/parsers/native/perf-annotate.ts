/**
 * perf annotate --stdio output parser
 *
 * `perf annotate --stdio` prints one block per DSO/symbol:
 *
 *    Percent | Source code & Disassembly of app for cycles:Pu (4 samples, ...)
 *    ------------------------------------------------------------------
 *          : 6      0000000000400744 <main>:
 *          : 12     int main(void) {
 *     0.00 :   400744: stp     x29, x30, [sp, #-160]!
 *    25.05 :   400754: add     x4, sp, #0x10 // app.c:10
 *
 * Rows carry either an assembly instruction (address plus mnemonic) or a
 * source line. The parser keeps both so callers can report the hottest
 * instruction and the hottest source line for one function.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { AnnotateResult } from "../../types/index.js";

const SECTION =
  /Source code & Disassembly of (.+?) for (.+?)\s*\((\d+) samples?/;
const PERCENT_LINE = /^\s*([\d.]*)\s*:\s?(.*)$/;
const ASM_LINE = /^([0-9a-f]+):\s+(.+)$/;
const SYMBOL_HEADER = /^(?:\d+\s+)?([0-9a-f]+)\s+<(.+)>:$/;
const NUMBERED_SOURCE = /^(\d+)\s{1,}(.+)$/;
const SOURCE_REF = /\/\/\s+(.+?):(\d+)\s*$/;
const SORTED_ROW = /^\s*([\d.]+)\s+(\S+):(\d+)\s*$/;

/** Parse `perf annotate --stdio [-l]` text into an AnnotateResult */
export function parsePerfAnnotate(
  output: string,
  options: { durationMs?: number } = {},
): AnnotateResult {
  const lines: AnnotateResult["lines"] = [];
  const sourceSummary: AnnotateResult["sourceSummary"] = [];
  let dso: string | undefined;
  let event: string | undefined;
  let fn: string | undefined;
  let sampleCount = 0;

  for (const rawLine of output.split(/\r?\n/)) {
    const section = SECTION.exec(rawLine);
    if (section !== null) {
      dso = section[1]?.trim();
      event = section[2]?.trim();
      const samples = Number.parseInt(section[3] ?? "0", 10);
      if (!Number.isNaN(samples) && samples > 0) {
        sampleCount += samples;
      }
      continue;
    }

    const sorted = SORTED_ROW.exec(rawLine);
    if (sorted !== null) {
      const percentage = Number.parseFloat(sorted[1] ?? "");
      const file = (sorted[2] ?? "").trim();
      const line = Number.parseInt(sorted[3] ?? "0", 10);
      if (!Number.isNaN(percentage) && file !== "") {
        sourceSummary.push({ file, line, percentage });
      }
      continue;
    }

    const row = PERCENT_LINE.exec(rawLine);
    if (row === null) {
      continue;
    }
    const percentageText = row[1] ?? "";
    const percentage =
      percentageText.trim() === ""
        ? 0
        : Number.parseFloat(percentageText);
    if (Number.isNaN(percentage)) {
      continue;
    }
    const rest = (row[2] ?? "").trim();

    const symbol = SYMBOL_HEADER.exec(rest);
    if (symbol !== null) {
      fn = symbol[2]?.trim();
      continue;
    }

    const asm = ASM_LINE.exec(rest);
    if (asm !== null) {
      let instruction = (asm[2] ?? "").trim();
      if (instruction === "") {
        continue;
      }
      let source: string | undefined;
      let sourceLine: number | undefined;
      const ref = SOURCE_REF.exec(instruction);
      if (ref !== null) {
        source = ref[1]?.trim();
        const parsedLine = Number.parseInt(ref[2] ?? "0", 10);
        if (!Number.isNaN(parsedLine)) {
          sourceLine = parsedLine;
        }
        instruction = instruction.slice(0, ref.index).trim();
      }
      lines.push({
        percentage,
        address: (asm[1] ?? "").trim(),
        instruction,
        ...(source === undefined ? {} : { source }),
        ...(sourceLine === undefined ? {} : { sourceLine }),
      });
      continue;
    }

    const source = NUMBERED_SOURCE.exec(rest);
    if (source !== null && source[2] !== undefined) {
      const sourceLine = Number.parseInt(source[1] ?? "0", 10);
      const text = source[2].trim();
      if (text !== "") {
        lines.push({
          percentage,
          source: text,
          ...(Number.isNaN(sourceLine) ? {} : { sourceLine }),
        });
      }
    }
  }

  if (lines.length === 0 && sourceSummary.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf annotate output: no annotated rows found",
      [
        "Verify the symbol exists in the perf.data file and the binary is not stripped.",
        "Re-record with `perf record -g` and a debug-info build.",
      ],
    );
  }

  const hotSpots = lines
    .filter((line) => line.instruction !== undefined && line.percentage > 0)
    .map((line) => ({
      instruction: line.instruction ?? "",
      percentage: line.percentage,
      ...(line.sourceLine === undefined ? {} : { sourceLine: line.sourceLine }),
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 20);

  return {
    tool: "perf",
    durationMs: options.durationMs ?? 0,
    ...(dso === undefined ? {} : { dso }),
    ...(event === undefined ? {} : { event }),
    ...(fn === undefined ? {} : { function: fn }),
    sampleCount,
    lines,
    sourceSummary: sourceSummary
      .sort((a, b) => b.percentage - a.percentage)
      .slice(0, 20),
    hotSpots,
  };
}