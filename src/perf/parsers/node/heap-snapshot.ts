/**
 * V8 heap snapshot (.heapsnapshot) parser
 *
 * Node heap snapshots store a flat `nodes` array laid out by
 * snapshot.meta.node_fields with type indices resolved through
 * node_types. Aggregates self_size per constructor name into a
 * HistogramResult so diffing reuses the shared heap-diff shape.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { HistogramResult } from "../../types/index.js";

interface HeapSnapshotDocument {
  snapshot?: { meta?: { node_fields?: unknown; node_types?: unknown } };
  nodes?: unknown;
  strings?: unknown;
}

/** Parse a V8 .heapsnapshot JSON document into a HistogramResult */
export function parseHeapSnapshot(
  content: string,
  options: { file?: string; top?: number } = {},
): HistogramResult {
  const source = options.file ?? "heap snapshot";
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Capture a heap snapshot with `dap perf run node.heap` first."],
    );
  }
  let document: HeapSnapshotDocument;
  try {
    document = JSON.parse(trimmed) as HeapSnapshotDocument;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Failed to parse ${source} as JSON`,
      ["Heap snapshots must be valid V8 .heapsnapshot JSON documents."],
      { cause: error },
    );
  }

  const nodeFields = document.snapshot?.meta?.node_fields;
  const nodeTypes = document.snapshot?.meta?.node_types;
  const nodes = document.nodes;
  const strings = document.strings;
  if (
    !Array.isArray(nodeFields) ||
    !Array.isArray(nodes) ||
    !Array.isArray(strings) ||
    !Array.isArray(nodeTypes) ||
    !Array.isArray(nodeTypes[0])
  ) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is missing snapshot meta, nodes or strings`,
      ["Heap snapshots must come from a V8 engine (Chrome, Node)."],
    );
  }

  const fields = nodeFields.map((field) => String(field));
  const typeIndex = fields.indexOf("type");
  const nameIndex = fields.indexOf("name");
  const sizeIndex = fields.indexOf("self_size");
  if (typeIndex < 0 || nameIndex < 0 || sizeIndex < 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} meta is missing type/name/self_size fields`,
      ["The snapshot may come from an unsupported V8 version."],
    );
  }
  const stride = fields.length;
  if (stride === 0 || nodes.length % stride !== 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} node array does not match the declared field stride`,
      ["The snapshot file may be truncated."],
    );
  }
  const typeNames = (nodeTypes[0] as unknown[]).map((entry) => String(entry));

  const byClass = new Map<string, { instances: number; bytes: number }>();
  for (let offset = 0; offset < nodes.length; offset += stride) {
    const typeValue = nodes[offset + typeIndex];
    const nameValue = nodes[offset + nameIndex];
    const sizeValue = nodes[offset + sizeIndex];
    const typeName =
      typeof typeValue === "number" ? typeNames[typeValue] ?? "unknown" : "unknown";
    // Synthetic / detached internal types carry no application objects.
    if (typeName === "synthetic" || typeName === "internal") {
      continue;
    }
    const name =
      typeof nameValue === "number" && nameValue >= 0 && nameValue < strings.length
        ? String(strings[nameValue])
        : "unknown";
    const bytes = typeof sizeValue === "number" && sizeValue > 0 ? sizeValue : 0;
    if (bytes === 0) {
      continue;
    }
    const entry = byClass.get(name) ?? { instances: 0, bytes: 0 };
    entry.instances += 1;
    entry.bytes += bytes;
    byClass.set(name, entry);
  }

  const top = options.top ?? 50;
  const rows = [...byClass.entries()]
    .map(([className, entry]) => ({ className, ...entry }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, top);
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No heap objects found in ${source}`,
      ["The snapshot may contain only synthetic nodes; capture again on a warm heap."],
    );
  }
  return {
    rows,
    totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    totalInstances: rows.reduce((sum, row) => sum + row.instances, 0),
    timestamp: new Date(),
  };
}
