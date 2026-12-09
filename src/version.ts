/**
 * Single source of the package version for runtime surfaces.
 *
 * The CLI `--version` flag, the `version` command and the daemon
 * hello/status responses all read this constant, so integrators probing
 * "which build is running" get one answer everywhere. The npm `version`
 * field in package.json is package metadata and is intentionally not read
 * at runtime; this module is the runtime truth.
 */

export const PACKAGE_VERSION = "0.1.0";
