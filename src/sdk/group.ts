/**
 * Multi-target orchestration
 *
 * `DebuggerGroup` coordinates several `Debugger` instances for headless
 * multi-target / parallel debugging scenarios. It only orchestrates: it holds
 * no protocol details and simply sequences or fans out work over the named
 * debuggers it contains.
 */

import type { Debugger } from "./debugger.js";
import type { DisconnectOptions } from "./debugger.js";

/** A named debugger entry in a group */
export interface NamedDebugger {
  name: string;
  debugger: Debugger;
}

/**
 * A collection of named debuggers that can be driven serially or in parallel.
 */
export class DebuggerGroup {
  private readonly entries = new Map<string, Debugger>();

  constructor(initial?: NamedDebugger[]) {
    if (initial !== undefined) {
      for (const entry of initial) {
        this.add(entry.name, entry.debugger);
      }
    }
  }

  /** Add (or replace) a named debugger */
  add(name: string, dbg: Debugger): this {
    this.entries.set(name, dbg);
    return this;
  }

  /** Get a debugger by name */
  get(name: string): Debugger | undefined {
    return this.entries.get(name);
  }

  /** Whether a debugger with the given name exists */
  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** All registered names, in insertion order */
  names(): string[] {
    return Array.from(this.entries.keys());
  }

  /** Number of registered debuggers */
  get size(): number {
    return this.entries.size;
  }

  /** Run `fn` against each debugger sequentially, in insertion order */
  async each(fn: (dbg: Debugger, name: string) => Promise<void> | void): Promise<void> {
    for (const [name, dbg] of this.entries) {
      await fn(dbg, name);
    }
  }

  /** Run `fn` against every debugger concurrently and wait for all to finish */
  async parallel(fn: (dbg: Debugger, name: string) => Promise<void> | void): Promise<void> {
    await Promise.all(
      Array.from(this.entries).map(async ([name, dbg]) => fn(dbg, name)),
    );
  }

  /** Terminate every debugger (stops SDK-managed targets) */
  async stopAll(): Promise<void> {
    await this.each(async (dbg) => {
      await dbg.terminate().catch(() => {});
    });
  }

  /** Disconnect every debugger without necessarily terminating targets */
  async disconnectAll(options?: DisconnectOptions): Promise<void> {
    await this.each(async (dbg) => {
      await dbg.disconnect(options).catch(() => {});
    });
  }
}
