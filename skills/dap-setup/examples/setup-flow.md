# Setup flow example

From a fresh machine to the first successful probe, as a transcript.

```console
$ node --version
v22.14.0
$ npm install -g cli-debugger
$ dap version --json
{"version":{"package":"0.1.0",...}}
$ dap daemon start
$ dap daemon status
$ dap daemon stop
```

`dap version --json` prints one JSON object on a line carrying a `version` object with a `package` field; anything else means the install is broken. `dap daemon status` shows the per-session capability table and is empty on a fresh daemon. If the probe fails, fix availability first and never proceed to debugging commands.