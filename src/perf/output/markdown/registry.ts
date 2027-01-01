/**
 * Typed render registry for perf Markdown results
 *
 * For results that already have a strong TypeScript contract, this provides
 * explicit, typed accessors: renaming a result field becomes a compile error
 * instead of a silent data drop. Kinds without a typed spec are rendered by the
 * general NAMED_ARRAYS rules.
 */

import type {
  CpuDiffResult,
  CpuProfileResult,
  HeapDiffResult,
} from "../../types/index.js";
import { formatBytes, formatCell, isRecord, table } from "./table.js";

/** One top-N section with a typed row-to-cells renderer */
export interface RenderSection {
  /** Result array field name (e.g. "hotSpots") */
  key: string;
  /** Section heading */
  title: string;
  /** Format one row into [name, value] cells (field access is type-checked) */
  toCells: (row: unknown) => [string, string];
}

/** A capability kind's render spec */
export interface ResultRenderSpec {
  sections: RenderSection[];
}

/**
 * Render one named-array section: two `name`/`value` columns, a `top N` heading
 * and a truncation note, matching the general NAMED_ARRAYS rendering.
 */
export function renderSection(
  section: RenderSection,
  value: unknown[],
  top: number,
): string[] {
  if (value.length === 0) {
    return [];
  }
  const rows: string[][] = [];
  for (const entry of value.slice(0, top)) {
    if (!isRecord(entry)) {
      continue;
    }
    rows.push(section.toCells(entry));
  }
  if (rows.length === 0) {
    return [];
  }
  const lines = [`## ${section.title} (top ${Math.min(top, value.length)})`, ""];
  lines.push(...table(["name", "value"], rows));
  if (value.length > top) {
    lines.push("", `… ${value.length - top} more (see appendix)`);
  }
  lines.push("");
  return lines;
}

/**
 * Typed render specs keyed by capability kind (P1a: strongly-typed core results).
 *
 * Each `toCells` casts one row to its concrete result type, so the field access
 * (`r.symbol`, `r.bytesDelta`, ...) is checked by the compiler. The selected
 * fields mirror the NAMED_ARRAYS rules for the same key so output stays stable.
 */
export const RESULT_RENDER_SPECS: Record<string, ResultRenderSpec> = {
  "cpu.profile": {
    sections: [
      {
        key: "hotSpots",
        title: "CPU hot spots",
        toCells: (row) => {
          const r = row as CpuProfileResult["hotSpots"][number];
          return [formatCell(r.symbol), formatCell(r.percentage)];
        },
      },
    ],
  },
  "cpu.offcpu": {
    sections: [
      {
        key: "hotSpots",
        title: "CPU hot spots",
        toCells: (row) => {
          const r = row as { symbol?: string; percentage?: number };
          return [formatCell(r.symbol), formatCell(r.percentage)];
        },
      },
    ],
  },
  "mem.diff": {
    sections: [
      {
        key: "growth",
        title: "Heap growth",
        toCells: (row) => {
          const r = row as HeapDiffResult["growth"][number];
          return [formatCell(r.className), formatBytes(r.bytesDelta)];
        },
      },
    ],
  },
  "cpu.diff": {
    sections: [
      {
        key: "added",
        title: "Added symbols",
        toCells: (row) => {
          const r = row as CpuDiffResult["added"][number];
          return [formatCell(r.symbol), formatCell(r.currentPercent)];
        },
      },
      {
        key: "removed",
        title: "Removed symbols",
        toCells: (row) => {
          const r = row as CpuDiffResult["removed"][number];
          return [formatCell(r.symbol), formatCell(r.baselinePercent)];
        },
      },
      {
        key: "changed",
        title: "Changed symbols",
        toCells: (row) => {
          const r = row as CpuDiffResult["changed"][number];
          return [formatCell(r.symbol), formatCell(r.deltaPercent)];
        },
      },
    ],
  },
};
