# Error mapping

Classify every debugger error into one class by matching its signal. The class decides whether the caller waits, fixes, reconciles versions, or checks credentials.

| Signal | Class | Action |
|---|---|---|
| no response, timeout, nonzero backend exit, failed probe | Unavailable | wait and back off; no tight retry loops; fail fast while the breaker is open |
| bad parameters, unknown session, unknown breakpoint, unsupported operation | Rejected | fix the request; never retry it unchanged |
| `protocol_mismatch`, undecodable output, missing envelope fields | Protocol | stop and reconcile both ends; never retry |
| refused authentication, out-of-scope project | Credential | check credentials and scope; retrying is pointless |
| `Cannot connect to debug daemon at <socket>` | Unavailable | start the daemon or enable auto-start; check the socket path |
| `permission_denied` / `attach_failed` on sampling | Unavailable | check ptrace scope and target liveness; wrapped execution needs no attach |

CLI exit codes track the classes: input, connection, protocol, command and internal errors each carry a fixed code, so scripts can branch on it.
