# API overview

Lifecycle modes, configuration semantics, event model and subsidiary modules.

## Connection modes

Direct connect owns its session in-process. Daemon-hosted connect keeps the session in the daemon. Managed launch spawns the target, optionally daemon-hosted. Attach reaches a live adapter or an existing daemon session. Disconnect optionally keeps the daemon session alive; terminate ends the target.

## Configuration semantics

No-argument connect resolves schema defaults, files and environment automatically. Explicit arguments never implicitly merge with files or environment; bridging helpers express mixed semantics explicitly. Launch and attach require an explicit program and never read configuration automatically.

## Event model

Handlers subscribe before waiting: breakpoints, output lines, thread changes and state transitions. Waiting for a stop event always carries a timeout. Output buffers drain explicitly; event replay starts from a sequence number.

## Subsidiary modules

Query builds rich inspections with source context and filters. Assert serves tests with evaluation and frame assertions. Format renders strings for embedding. Group orchestrates named targets serially or in parallel and stops them together. Launch normalizes user options into connection configs and infers protocols from program paths. The performance client aggregates target resolution, runners, composition workflows, run archives, gates and report export over one dispatch entry; the low-level analyzer stays exposed as an escape hatch.
