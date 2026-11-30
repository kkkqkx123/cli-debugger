/**
 * Perf error model
 *
 * Perf uses its own string error codes instead of extending the numeric
 * APIError code space. Suggestions are always English to match the project
 * convention for user-facing code strings.
 */

/** Perf error codes */
export const PerfErrorCode = {
  ToolNotFound: "perf.tool_not_found",
  PermissionDenied: "perf.permission_denied",
  AttachFailed: "perf.attach_failed",
  CommandTimeout: "perf.command_timeout",
  CommandCancelled: "perf.command_cancelled",
  CommandFailed: "perf.command_failed",
  SpawnFailed: "perf.spawn_failed",
  InvalidTarget: "perf.invalid_target",
  UnsupportedPlatform: "perf.unsupported_platform",
  OutputParseError: "perf.output_parse_error",
  TargetNotJvm: "perf.target_not_jvm",
  AlreadyRegistered: "perf.already_registered",
  InvalidInput: "perf.invalid_input",
  NotImplemented: "perf.not_implemented",
  JmxUnreachable: "perf.jmx_unreachable",
  JmxAuthFailed: "perf.jmx_auth_failed",
  JmxUnsupported: "perf.jmx_unsupported",
} as const;

/** Union of all perf error codes */
export type PerfErrorCodeValue =
  (typeof PerfErrorCode)[keyof typeof PerfErrorCode];

/** Serialized form of a PerfError */
export interface PerfErrorJSON {
  type: "perf";
  code: PerfErrorCodeValue;
  message: string;
  suggestions: string[];
}

/** Error raised by the perf domain */
export class PerfError extends Error {
  readonly type = "perf" as const;
  readonly code: PerfErrorCodeValue;
  readonly suggestions: string[];

  constructor(
    code: PerfErrorCodeValue,
    message: string,
    suggestions: string[] = [],
    options?: { cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "PerfError";
    this.code = code;
    this.suggestions = suggestions;
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, PerfError);
    }
  }

  toJSON(): PerfErrorJSON {
    return {
      type: this.type,
      code: this.code,
      message: this.message,
      suggestions: [...this.suggestions],
    };
  }
}

/** Check whether a value is a PerfError */
export function isPerfError(value: unknown): value is PerfError {
  return value instanceof PerfError;
}