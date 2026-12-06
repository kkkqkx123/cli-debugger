"""Daemon IPC protocol constants and value tagging.

Mirrors ``src/daemon/protocol.ts``: protocol version, command names, the
invoke whitelist and the tagged-value encode/decode rules used to carry
Date-like and oversized integer values across the JSON transport.
"""

from __future__ import annotations

import datetime as _dt
from typing import Any

# Fixed at 1 for the open beta; mismatches are rejected, never migrated.
PROTOCOL_VERSION = 1

# Frame limits (see src/ipc/transport.ts)
HEADER_SIZE = 4
MAX_FRAME_SIZE = 32 * 1024 * 1024

# Default socket file name (POSIX default endpoint)
DEFAULT_SOCKET_NAME = "cli-debugger-daemon.sock"

# Environment variables honoured by endpoint resolution
ENV_SOCKET_PATH = "CLI_DEBUGGER_SOCK"
ENV_PROJECT = "CLI_DEBUGGER_PROJECT"
ENV_RUNTIME_DIR = "XDG_RUNTIME_DIR"

# Core daemon commands (perf.* extension commands are transparent pass-through)
COMMAND_HELLO = "hello"
COMMAND_PING = "ping"
COMMAND_STATUS = "status"
COMMAND_SHUTDOWN = "shutdown"
COMMAND_SESSIONS = "sessions"
COMMAND_DEBUG = "debug"
COMMAND_ATTACH = "attach"
COMMAND_STOP = "stop"
COMMAND_STATE = "state"
COMMAND_SEQ = "seq"
COMMAND_INVOKE = "invoke"
COMMAND_WAIT_FOR_EVENT = "waitForEvent"
COMMAND_AWAIT = "await"
COMMAND_AWAIT_CANCEL = "awaitCancel"
COMMAND_LOGPOINT_CONTINUE = "logpointContinue"
COMMAND_EVENTS = "events"
COMMAND_OUTPUT = "output"

# Await start-watermark modes
AWAIT_MODE_SINCE = "since"
AWAIT_MODE_NEW = "new"
AWAIT_MODE_ALL = "all"

# Methods allowed by the daemon's invoke command. Methods marked with a
# feature requirement are enforced server-side; listed here for reference.
INVOKE_METHODS: tuple[str, ...] = (
    "threads",
    "stack",
    "threadState",
    "suspend",
    "resume",
    "stepInto",
    "stepOver",
    "stepOut",
    "setBreakpoint",
    "removeBreakpoint",
    "clearBreakpoints",
    "breakpoints",
    "locals",
    "fields",
    "setField",
    "version",
    "capabilities",
    "protocolName",
    "supportedLanguages",
    "isConnected",
    "eval",
    "enableBreakpoint",
    "disableBreakpoint",
    "getBreakpointInfo",
    "expandVariable",
    "getTargetMetadata",
    "getTypeInfo",
    "getSymbol",
    "getThreadBatchInfo",
    "resolvePerfTargetHint",
    "supportsPerf",
)

_DATE_TAG = "__date"
_BIGINT_TAG = "__bigint"
_UNDEFINED_TAG = "__undefined"
_CYCLE_TAG = "__cycle"


def encode_value(value: Any) -> Any:
    """Encode Python values into tagged transport form.

    ``datetime``/``date`` objects become ``{"__date": "<ISO 8601>"}``.
    Python ints are emitted as plain JSON numbers (arbitrary precision is a
    property of the receiver's JSON parser); ``None`` stays ``null`` because
    the protocol has no outbound undefined representation.
    """
    if isinstance(value, (_dt.datetime, _dt.date)):
        return {_DATE_TAG: value.isoformat()}
    if isinstance(value, dict):
        return {key: encode_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [encode_value(item) for item in value]
    return value


def decode_value(value: Any) -> Any:
    """Recursively restore tagged transport values.

    ``__date`` becomes ``datetime``, ``__bigint`` becomes ``int``,
    ``__undefined`` and ``__cycle`` become ``None`` (Python has no distinct
    undefined; cycle placeholders are documented losses).
    """
    if isinstance(value, dict):
        if len(value) == 1 and isinstance(value.get(_DATE_TAG), str):
            return _dt.datetime.fromisoformat(value[_DATE_TAG])
        if len(value) == 1 and isinstance(value.get(_BIGINT_TAG), str):
            text = value[_BIGINT_TAG]
            try:
                return int(text)
            except ValueError:
                return text
        if len(value) == 1 and value.get(_UNDEFINED_TAG) is True:
            return None
        if len(value) == 1 and value.get(_CYCLE_TAG) is True:
            return None
        return {key: decode_value(item) for key, item in value.items()}
    if isinstance(value, list):
        return [decode_value(item) for item in value]
    return value
