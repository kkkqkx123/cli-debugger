/**
 * .NET gcdump file parser
 *
 * dotnet-gcdump writes a JSON document with TypeNames plus per-object
 * records. Aggregates object sizes per type name into a HistogramResult
 * so two gcdump files diff through the shared histogram shape.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { HistogramResult } from "../../types/index.js";

interface GcdumpDocument {
  Version?: unknown;
  TypeNames?: unknown;
  Objects?: unknown;
}

interface GcdumpObject {
  Type?: unknown;
  Size?: unknown;
}

/** Parse a dotnet-gcdump JSON document into a HistogramResult */
export function parseGcdumpFile(
  content: string,
  options: { file?: string; top?: number } = {},
): HistogramResult {
  const source = options.file ?? "gcdump file";
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Capture a gcdump with `dap perf run dotnet.gcdump` or dotnet-gcdump collect first."],
    );
  }
  let document: GcdumpDocument;
  try {
    document = JSON.parse(trimmed) as GcdumpDocument;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Failed to parse ${source} as JSON`,
      [
        "gcdump files are JSON documents written by dotnet-gcdump collect.",
        "For binary dumps run dotnet-gcdump report first and import its output.",
      ],
      { cause: error },
    );
  }
  const typeNames = Array.isArray(document.TypeNames)
    ? document.TypeNames.map((entry) => String(entry))
    : [];
  if (!Array.isArray(document.Objects) || typeNames.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is missing TypeNames or Objects arrays`,
      ["The gcdump may come from an unsupported dotnet-gcdump version."],
    );
  }

  const byType = new Map<string, { instances: number; bytes: number }>();
  for (const raw of document.Objects) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const record = raw as GcdumpObject;
    const typeIndex = Number(record.Type);
    const size = Number(record.Size);
    if (!Number.isInteger(typeIndex) || typeIndex < 0 || typeIndex >= typeNames.length) {
      continue;
    }
    if (!Number.isFinite(size) || size <= 0) {
      continue;
    }
    const className = typeNames[typeIndex] ?? "unknown";
    const entry = byType.get(className) ?? { instances: 0, bytes: 0 };
    entry.instances += 1;
    entry.bytes += size;
    byType.set(className, entry);
  }

  const top = options.top ?? 50;
  const rows = [...byType.entries()]
    .map(([className, entry]) => ({ className, ...entry }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, top);
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No live objects found in ${source}`,
      ["The gcdump may capture an empty heap; collect after the workload runs."],
    );
  }
  return {
    rows,
    totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    totalInstances: rows.reduce((sum, row) => sum + row.instances, 0),
    timestamp: new Date(),
  };
}
