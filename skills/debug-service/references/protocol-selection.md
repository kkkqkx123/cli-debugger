# Protocol selection

Pick protocol and launch mode by target type. Extension-to-protocol mapping is shared with CLI autodetection.

- Go targets use the Delve protocol; the target machine must serve Delve.
- Java targets use JDWP; the target must start with debug flags.
- Python targets use the debugpy protocol; the target must load the debug module and listen first.
- JavaScript and TypeScript use the inspector protocol, attached straight to the Node inspector port.
- Local binaries use the LLDB protocol, local targets only, never cross-machine.
- Other adapter protocols need a manually started adapter plus attach without launch.

Launch versus attach: local launch requires a loopback address; remote targets always attach. PID attach is local only. A local program with a non-loopback target and no custom launch command fails fast; switch to attach or forward ports first.

Path mapping: remote-to-local applies to source display and local file reads; local-to-remote applies to breakpoint delivery. Unmapped behavior is unchanged.
