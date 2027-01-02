/**
 * Launch type contracts
 *
 * Shared error and specification types used by the launch command builders,
 * the managed target process wrapper and the launch orchestration entry.
 */

/** Launch configuration error */
export class LaunchError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "LaunchError";
  }

  /** Convert to JSON-serializable object */
  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message };
  }
}

/** Resolved command used to start a target or adapter */
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}
