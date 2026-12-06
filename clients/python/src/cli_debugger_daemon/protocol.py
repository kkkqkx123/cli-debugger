"""Daemon IPC protocol constants and value tagging.

Mirrors ``src/daemon/protocol.ts``: protocol version, command names, the
invoke whitelist and the tagged-value encode/decode rules used to carry
Date-like and oversized integer values across the JSON transport.
"""

from __future__ import annotations

import datetime as _dt
import math
from typing import Any, Optional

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

# Declarative invoke surface, mirrored from ``INVOKE_METHODS`` in
# ``src/daemon/protocol.ts``. The second element is the extended feature the
# session must support (see FeatureNames); enforcement stays server-side, the
# metadata is exposed so callers can anticipate ``unsupported_operation``.
INVOKE_METHOD_SPECS: tuple[tuple[str, Optional[str]], ...] = (
    ("threads", None),
    ("stack", None),
    ("threadState", None),
    ("suspend", None),
    ("resume", None),
    ("stepInto", None),
    ("stepOver", None),
    ("stepOut", None),
    ("setBreakpoint", None),
    ("removeBreakpoint", None),
    ("clearBreakpoints", None),
    ("breakpoints", None),
    ("locals", None),
    ("fields", None),
    ("setField", None),
    ("version", None),
    ("capabilities", None),
    ("protocolName", None),
    ("supportedLanguages", None),
    ("isConnected", None),
    ("eval", "eval"),
    ("enableBreakpoint", None),
    ("disableBreakpoint", None),
    ("getBreakpointInfo", "extendedBreakpointInfo"),
    ("expandVariable", "expandVariable"),
    ("getTargetMetadata", "targetMetadata"),
    ("getTypeInfo", "typeInfo"),
    ("getSymbol", "symbolInfo"),
    ("getThreadBatchInfo", "threadBatchInfo"),
    ("resolvePerfTargetHint", None),
    ("supportsPerf", None),
)

# Methods allowed by the daemon's invoke command.
INVOKE_METHODS: tuple[str, ...] = tuple(method for method, _ in INVOKE_METHOD_SPECS)

# Method name -> required extended feature, for methods that are capability-gated.
INVOKE_FEATURE_REQUIREMENTS: dict[str, str] = {
    method: feature
    for method, feature in INVOKE_METHOD_SPECS
    if feature is not None
}

_DATE_TAG = "__date"
_BIGINT_TAG = "__bigint"
_UNDEFINED_TAG = "__undefined"
_CYCLE_TAG = "__cycle"


def _parse_iso_datetime(text: str) -> _dt.datetime:
    """Parse an ISO 8601 timestamp emitted by the daemon.

    ``Date.toISOString()`` always ends with ``Z``. Python's
    ``datetime.fromisoformat`` only accepts ``Z`` from 3.11 onwards, so the
    suffix is normalized to an explicit UTC offset to honour the declared
    ``requires-python >= 3.10`` floor.
    """
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    return _dt.datetime.fromisoformat(text)


def encode_value(value: Any, _seen: Optional[set] = None) -> Any:
    """Encode Python values into tagged transport form.

    ``datetime``/``date`` objects become ``{"__date": "<ISO 8601>"}``.
    Python ints are emitted as plain JSON numbers (arbitrary precision is a
    property of the receiver's JSON parser); ``None`` stays ``null`` because
    the protocol has no outbound undefined representation. Cyclic containers
    become ``{"__cycle": true}`` and non-finite floats become ``null``,
    matching ``JSON.stringify`` semantics on the TypeScript side.
    """
    if _seen is None:
        _seen = set()
    if isinstance(value, (_dt.datetime, _dt.date)):
        return {_DATE_TAG: value.isoformat()}
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return None
    if isinstance(value, dict):
        marker = id(value)
        if marker in _seen:
            return {_CYCLE_TAG: True}
        _seen.add(marker)
        try:
            return {key: encode_value(item, _seen) for key, item in value.items()}
        finally:
            _seen.discard(marker)
    if isinstance(value, (list, tuple)):
        marker = id(value)
        if marker in _seen:
            return {_CYCLE_TAG: True}
        _seen.add(marker)
        try:
            return [encode_value(item, _seen) for item in value]
        finally:
            _seen.discard(marker)
    return value


def decode_value(value: Any) -> Any:
    """Recursively restore tagged transport values.

    ``__date`` becomes ``datetime``, ``__bigint`` becomes ``int``,
    ``__undefined`` and ``__cycle`` become ``None`` (Python has no distinct
    undefined; cycle placeholders are documented losses).
    """
    if isinstance(value, dict):
        if len(value) == 1 and isinstance(value.get(_DATE_TAG), str):
            return _parse_iso_datetime(value[_DATE_TAG])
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
