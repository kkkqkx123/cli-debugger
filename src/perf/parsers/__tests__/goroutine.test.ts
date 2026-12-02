/**
 * Tests for goroutine dump parsing
 */

import { describe, expect, it } from "vitest";
import { parseGoroutineDump } from "../go/goroutine.js";

const DEBUG1 = `goroutine profile: total 3
1 @ 0x448bf1 0x48b01d
#\t0x448bf0\truntime/pprof.writeRuntimeProfile+0x10\t/usr/lib/go/src/runtime/pprof/pprof.go:848
#\t0x48b01c\truntime/pprof.writeGoroutine+0x44\t/usr/lib/go/src/runtime/pprof/pprof.go:781

1 @ 0x48c20a 0x48ffa5
#\t0x48ffa4\ttime.Sleep+0x164\t/usr/lib/go/src/runtime/time.go:368

1 @ 0x4930a1
`;

const LEGACY = `goroutine profile: total 2
goroutine 1 [running]:
main.main()
\t/tmp/main.go:10
goroutine 2 [IO wait]:
net.poll()
\t/usr/lib/go/src/net/poll.go:100
`;

describe("parseGoroutineDump", () => {
  it("parses debug=1 PC blocks", () => {
    const dump = parseGoroutineDump(DEBUG1);
    expect(dump.total).toBe(3);
    expect(dump.goroutines.length).toBeGreaterThanOrEqual(2);
    expect(dump.goroutines[0]?.stack[0]).toContain("pprof.go");
  });

  it("parses legacy goroutine headers", () => {
    const dump = parseGoroutineDump(LEGACY);
    expect(dump.goroutines).toHaveLength(2);
    expect(dump.goroutines[0]).toMatchObject({ id: 1, state: "running" });
  });

  it("fails on empty output", () => {
    expect(() => parseGoroutineDump("")).toThrow();
  });
});
