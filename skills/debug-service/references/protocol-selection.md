# Protocol selection

Pick protocol and launch mapping by target type. Extension-to-protocol mapping is shared with CLI autodetection.

| Target | Protocol | Default port | First command |
|---|---|---|---|
| Go program | Delve (`dlv`) | `2345` | `dap debug --program main.go` |
| Java program | JDWP (`jdwp`) | `5005` | target starts with debug flags, then `dap debug jdwp --attach 127.0.0.1:5005` |
| Python program | debugpy (`py-debug`) | `5678` | target loads the debug module and listens first, then `dap debug py-debug --attach 127.0.0.1:5678` |
| JavaScript / TypeScript | inspector (`js-debug`) | `9229` | attach straight to the Node inspector port, or launch via `dap debug --program app.js` |
| Local binary (C/C++/Rust) | LLDB (`lldb`) | `12345` | local targets only: `dap debug --program ./app` or `--pid` attach |
| .NET / Ruby / PHP adapter | `dotnet` / `ruby` / `php` | `4711` / `1234` / `9003` | start the adapter manually, then attach without launch |

Launch versus attach: local launch requires a loopback address; remote targets always attach. PID attach is local only. A local program with a non-loopback target and no custom launch command fails fast; switch to attach or forward ports first.

Path mapping: remote-to-local applies to source display and local file reads; local-to-remote applies to breakpoint delivery. Unmapped behavior is unchanged.
