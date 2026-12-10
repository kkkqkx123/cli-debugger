# CLI session example

Stateless checks plus one daemon-backed breakpoint flow, as a transcript.

```console
$ dap version --json
{"version":{"package":"0.1.0",...}}
$ dap daemon status
$ dap daemon start
$ dap --daemon debug jdwp --attach 127.0.0.1:5005 &
$ dap --daemon sessions
$ dap --daemon threads
$ dap --daemon context 1
$ dap --daemon break add main.go:10
$ dap --daemon continue
$ dap --daemon await -t 30000
$ dap --daemon output
$ dap --daemon stop
```

`version` and `daemon status` are stateless and return in one call. Every target operation — `threads`, `context`, `break`, `continue`, `await` — runs inside the one daemon session; a bare `dap debug` without `--daemon` cannot be seen by later commands. `await` only consumes stop events newer than the call unless `--all` is passed. `context` reprints threads, stack, locals and breakpoints after each mutating command.