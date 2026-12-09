# Debugging session example

One complete breakpoint session using only stable subcommands.

Check preconditions first so runtime and debugger availability is confirmed. Then start a daemon-backed session so commands share it instead of rebuilding one per call. Set a breakpoint at the target location, continue, and await the stop with a timeout. On hit, inspect threads and variables, step as needed, then stop the session.

Read-only cases skip the full flow: version, threads, stack and sampling commands return in one call with no session kept.

For remote targets, forward the port to local loopback first and attach as local. Never expose the local daemon for remote reuse.
