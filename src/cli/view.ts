/**
 * Auto-context view resolution.
 *
 * Collapses the former per-field global flags into a single `--view <preset>`
 * shortcut plus `[view]` configuration defaults. Old flags remain supported
 * as deprecated overrides.
 */

import type { ContextField } from "./formatter.js";
import { VIEW_CONTEXT_FIELDS } from "../types/config.js";

/** Resolved view knobs applied to auto-context output */
export interface ViewPreset {
  fields?: ContextField[];
  stackLimit?: number;
  localsLimit?: number;
  threadsLimit?: number;
  sourceLimit?: number;
  outputLimit?: number;
  maxValueLength?: number;
  maxArrayPreview?: number;
  filter?: string;
}

const ALL_FIELDS = VIEW_CONTEXT_FIELDS as unknown as ContextField[];

/** Built-in presets selectable through `--view` */
export const VIEW_PRESETS: Record<string, ViewPreset> = {
  minimal: { fields: ["thread", "location"] },
  default: {},
  full: {
    fields: [...ALL_FIELDS],
    stackLimit: 100,
    localsLimit: 200,
    threadsLimit: 100,
    sourceLimit: 200,
    outputLimit: 200,
    maxValueLength: 2000,
    maxArrayPreview: 50,
  },
};

/**
 * Parse the `--view` value into a preset.
 *
 * Accepts a preset name (`minimal`, `default`, `full`) or a comma-separated
 * field list. Unknown presets that are not valid field lists raise an error so
 * typos do not silently fall back to the default view.
 */
export function parseViewFlag(raw: string | undefined): ViewPreset | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;

  const preset = VIEW_PRESETS[trimmed.toLowerCase()];
  if (preset !== undefined) return preset;

  const fields = trimmed
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  const known = VIEW_CONTEXT_FIELDS as readonly string[];
  const invalid = fields.filter((field) => !known.includes(field));
  if (fields.length === 0 || invalid.length > 0) {
    throw new Error(
      `Unknown --view '${raw}'. Use one of: ${Object.keys(VIEW_PRESETS).join(", ")}, ` +
        `or a comma-separated field list (${VIEW_CONTEXT_FIELDS.join(", ")}).`,
    );
  }
  return { fields: fields as ContextField[] };
}

/** Pick the first defined value, mirroring "later source wins" semantics */
function pick<T>(...values: Array<T | undefined>): T | undefined {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Merge view sources by priority: file config < preset < explicit old flags.
 */
export function mergeView(
  fileView: ViewPreset | undefined,
  preset: ViewPreset | undefined,
  explicit: ViewPreset | undefined,
): ViewPreset {
  const base = fileView ?? {};
  const mid = preset ?? {};
  const top = explicit ?? {};
  return {
    fields: pick(top.fields, mid.fields, base.fields),
    stackLimit: pick(top.stackLimit, mid.stackLimit, base.stackLimit),
    localsLimit: pick(top.localsLimit, mid.localsLimit, base.localsLimit),
    threadsLimit: pick(top.threadsLimit, mid.threadsLimit, base.threadsLimit),
    sourceLimit: pick(top.sourceLimit, mid.sourceLimit, base.sourceLimit),
    outputLimit: pick(top.outputLimit, mid.outputLimit, base.outputLimit),
    maxValueLength: pick(top.maxValueLength, mid.maxValueLength, base.maxValueLength),
    maxArrayPreview: pick(top.maxArrayPreview, mid.maxArrayPreview, base.maxArrayPreview),
    filter: pick(top.filter, mid.filter, base.filter),
  };
}
