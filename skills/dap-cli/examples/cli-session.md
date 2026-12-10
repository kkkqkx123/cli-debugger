# CLI session example

Read-only snapshots plus one daemon-backed breakpoint flow, as a transcript.

```console
$ dap version --json
{"version":"0.1.0",...}
$ dap --host 127.0.0.1 --port 5005 threads
$ dap --json stack --thread-id 1
$ dap --daemon debug --program ./app &
$ dap --daemon sessions
$ dap --daemon break add main.go:10
$ dap --daemon continue
$ dap --daemon await -t 30000
$ dap --daemon context
$ dap --daemon output
$ dap --daemon stop
```

Read-only verbs return in one call with no session kept. The stateful flow shares one daemon session across `break`, `continue` and `await`; `await` only consumes stop events newer than the call unless `--all` is passed. `context` reprints threads, stack, locals and breakpoints after each mutating command.
