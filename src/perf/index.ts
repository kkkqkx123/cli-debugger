/**
 * Perf domain entry point
 *
 * Importing this module registers the built-in tool and runtime provider
 * definitions, mirroring the protocol registry side effect in
 * src/protocol/index.ts.
 *
 * The public surface is curated: parsers and per-language profiler
 * implementations are internal and imported through their own modules.
 */

export * from "./types/index.js";
export * from "./errors.js";
export * from "./interface.js";
export * from "./capability.js";
export * from "./catalog/index.js";
export * from "./schema.js";
export * from "./store.js";
export * from "./gate/index.js";
export * from "./watch.js";
export * from "./artifacts.js";
export * from "./registry.js";
export * from "./target/index.js";
export * from "./presets.js";
export * from "./security.js";
export * from "./continuous.js";

// Diagnostics and delivery
export * from "./diagnostics/doctor.js";
export * from "./diagnostics/scenarios.js";
export * from "./diagnostics/actions.js";
export * from "./diagnostics/diagnose.js";
export * from "./output/markdown/index.js";
export * from "./output/html.js";
export * from "./output/bundle.js";
export * from "./output/report.js";
export * from "./output/visualize.js";

// Runners and composition
export * from "./runners/runner.js";
export * from "./runners/daemon-runner.js";
export * from "./runners/remote.js";
export * from "./runners/ssh-runner.js";
export * from "./runtime/index.js";
export * from "./compose/index.js";
export * from "./jmx/index.js";

// Aggregate analyzer (the profilers and parsers it uses stay internal)
export * from "./analysis/analyzer.js";

// Side-effect registration of built-in tools
import "./tools/registration.js";
