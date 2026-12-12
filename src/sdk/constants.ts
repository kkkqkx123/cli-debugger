/**
 * Shared default timeout constants for the SDK.
 *
 * One constant per semantic wait kind: the values intentionally differ
 * (target startup takes longer than a single assertion), what is unified is
 * the single definition site referenced by Zod schemas and runtime defaults.
 */

import { DEFAULT_DEBUG_TIMEOUT } from "../types/config.js";

/** Connection and command timeout (DebugConfig.timeoutMs) */
export const DEFAULT_COMMAND_TIMEOUT_MS = DEFAULT_DEBUG_TIMEOUT;

/** Managed launch: target process startup takes longer than plain connect */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 60000;

/** Waiting for a stop event (waitForStop / continueTo) */
export const DEFAULT_STOP_WAIT_TIMEOUT_MS = 30000;

/** Single assertion wait (assert / perf assert) */
export const DEFAULT_ASSERT_TIMEOUT_MS = 5000;
