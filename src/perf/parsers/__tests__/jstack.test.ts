/**
 * Tests for jstack parsing
 */

import { describe, expect, it } from "vitest";
import { countThreadStates, parseThreadDump } from "../jvm/jstack.js";

const DUMP = `2026-11-30 09:37:47
Full thread dump OpenJDK 64-Bit Server VM (21.0.13.1+2 mixed mode, sharing)

"main" #1 prio=5 os_prio=0 tid=0x00007f001 nid=101 waiting on condition  [0x1234]
   java.lang.Thread.State: TIMED_WAITING (sleeping)
\tat java.lang.Thread.sleep(Native Method)
\tat SimpleProgram.main(SimpleProgram.java:21)

   Locked ownable synchronizers:
\t- None

"Reference Handler" #9 daemon prio=10 tid=0x00007f002 nid=102 waiting on condition
   java.lang.Thread.State: RUNNABLE
\tat java.lang.ref.Reference.waitForReferencePendingList(Native Method)

"Finalizer" #10 daemon prio=8 tid=0x00007f003 nid=103 in Object.wait()
   java.lang.Thread.State: WAITING (on object monitor)
\t- waiting on <0x123> (a java.lang.ref.ReferenceQueue$Lock)

"Blocked-1" #11 prio=5 tid=0x00007f004 nid=104 waiting for monitor entry
   java.lang.Thread.State: BLOCKED (on object monitor)
\tat Foo.bar(Foo.java:10)

JNI global refs: 5, weak refs: 0
`;

const DEADLOCK_DUMP = `${DUMP}
Found one Java-level deadlock:
=============================
"Thread-A":
  waiting to lock monitor 0x001 (object 0xaaa, a Foo),
  which is held by "Thread-B"
"Thread-B":
  waiting to lock monitor 0x002 (object 0xbbb, a Bar),
  which is held by "Thread-A"

Found 1 deadlock.
`;

describe("parseThreadDump", () => {
  it("parses threads with states and frames", () => {
    const dump = parseThreadDump(DUMP);
    expect(dump.threads.length).toBeGreaterThanOrEqual(4);
    const main = dump.threads.find((thread) => thread.name === "main");
    expect(main?.state).toBe("TIMED_WAITING");
    expect(main?.frames.length).toBeGreaterThan(0);
    expect(dump.deadlocks).toEqual([]);
  });

  it("classifies blocked threads", () => {
    const dump = parseThreadDump(DUMP);
    const blocked = dump.threads.find((thread) => thread.name === "Blocked-1");
    expect(blocked?.state).toBe("BLOCKED");
  });

  it("extracts deadlock cycles", () => {
    const dump = parseThreadDump(DEADLOCK_DUMP);
    expect(dump.deadlocks).toHaveLength(1);
    expect(dump.deadlocks[0]).toEqual(
      expect.arrayContaining(["Thread-A", "Thread-B"]),
    );
  });

  it("counts states for aggregation", () => {
    const dump = parseThreadDump(DUMP);
    const stats = countThreadStates(dump);
    const byState = new Map(stats.map((entry) => [entry.state, entry.count]));
    expect(byState.get("TIMED_WAITING")).toBe(1);
    expect(byState.get("RUNNABLE")).toBe(1);
  });

  it("fails on empty output", () => {
    expect(() => parseThreadDump("")).toThrow();
  });
});
