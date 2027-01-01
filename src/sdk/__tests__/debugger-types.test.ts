/**
 * Guards the split of Debugger option types into `debugger-types.ts`.
 *
 * The public option/result types must stay importable from both the extracted
 * module and the `debugger.ts` facade (re-exported), so existing consumers do
 * not break. This test only needs to compile; the runtime assertion is a
 * trivial sanity check.
 */
import { describe, it, expect } from "vitest";
import type { WatchOptions as WatchOptionsFromTypes } from "../debugger-types.js";
import type { WatchOptions as WatchOptionsFromFacade } from "../debugger.js";
import type {
  BreakpointOptions,
  ContinueToOptions,
  SavedBreakpoint,
} from "../debugger-types.js";

describe("debugger option types module split", () => {
  it("keeps option types importable from both modules", () => {
    // Type identity: the facade re-export must be the same type as the module.
    const fromTypes: WatchOptionsFromTypes = { intervalMs: 100 };
    const fromFacade: WatchOptionsFromFacade = fromTypes;
    const bp: BreakpointOptions = { condition: "x > 1" };
    const cont: ContinueToOptions = { timeoutMs: 5000 };
    const saved: SavedBreakpoint = { location: "a.ts:1" };
    expect(fromFacade.intervalMs).toBe(100);
    expect(bp.condition).toBe("x > 1");
    expect(cont.timeoutMs).toBe(5000);
    expect(saved.location).toBe("a.ts:1");
  });
});
