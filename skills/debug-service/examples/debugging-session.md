# Debugging session example

One complete breakpoint session using only stable subcommands, as a transcript.

```console
$ dap version --json
{"version":{"package":"0.1.0",...}}
$ dap daemon start
$ dap --daemon debug --program ./app &
$ dap --daemon break add app.py:42
$ dap --daemon continue
$ dap --daemon await -t 30000
$ dap --daemon threads
$ dap --daemon context 1
$ dap --daemon step over
$ dap --daemon output
$ dap --daemon stop
```

Check preconditions first so runtime and debugger availability is confirmed. Then start the daemon and a daemon-backed session so every command shares it instead of rebuilding one per call. Set a breakpoint at the target location, continue, and await the stop with a timeout. On hit, inspect threads and variables, step as needed, then stop the session.

Only truly stateless commands (`version`, `daemon status`) skip the session. `threads`, `context` and sampling against a live target require an active daemon session.

For remote targets, forward the port to local loopback first and attach as local. Never expose the local daemon for remote reuse.