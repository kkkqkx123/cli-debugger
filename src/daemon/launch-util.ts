/**
 * Shared async helpers for launch orchestration and target lifecycle.
 */

/** Promise-based sleep */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
