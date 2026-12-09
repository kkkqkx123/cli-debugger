# Error mapping

Classify every debugger error into one of four classes. The class decides whether the caller waits, fixes, reconciles versions, or checks credentials.

- Unavailable: connection failure, timeout, nonzero backend exit, failed probe. Wait and back off; no tight retry loops. Fail fast while the breaker is open.
- Rejected: bad parameters, unknown session, unknown breakpoint, unsupported operation. Fix the request; never retry it unchanged.
- Protocol: undecodable output, version mismatch, missing envelope fields. Stop and reconcile both ends; never retry.
- Credential: refused authentication, out-of-scope project. Check credentials and scope; retrying is pointless.

CLI exit codes track the classes: input, connection, protocol, command and internal errors each carry a fixed code, so scripts can branch on it.
