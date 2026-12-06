"""Error types for the daemon IPC client."""

from __future__ import annotations

from typing import Any, Dict, Optional

# Error types produced by the protocol layer's APIError. Keep in sync with
# ``ErrorType`` in ``src/protocol/errors.ts``.
ERROR_TYPES: tuple[str, ...] = (
    "InputError",
    "ConnectionError",
    "ProtocolError",
    "CommandError",
    "InternalError",
)


class FrameError(ValueError):
    """Raised when a frame violates the size or encoding constraints."""


class DaemonError(Exception):
    """Error returned by the daemon or produced locally by the client."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    def __str__(self) -> str:
        return f"[{self.code}] {self.message}"


class DaemonAPIError(DaemonError):
    """Daemon error that forwards a structured APIError from the protocol layer.

    Attributes mirror the serialized APIError fields:
    ``error_type`` (InputError/ConnectionError/ProtocolError/CommandError/
    InternalError), ``error_code`` (numeric) and ``context`` (payload dict).
    """

    def __init__(
        self,
        code: str,
        message: str,
        error_type: Optional[str] = None,
        error_code: Optional[int] = None,
        context: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(code, message)
        self.error_type = error_type
        self.error_code = error_code
        self.context = context


def error_from_response(error: dict) -> DaemonError:
    """Build the appropriate DaemonError from an IPC ``error`` object.

    A structured APIError is recognized only when the payload has every field
    required by the TypeScript reference (``isSerializedAPIError``): a valid
    ``errorType`` enum value, a numeric ``errorCode`` and a string ``message``.
    Partial payloads stay a plain ``DaemonError``.
    """
    code = str(error.get("code", "internal_error"))
    message = str(error.get("message", ""))
    error_type = error.get("errorType")
    error_code = error.get("errorCode")
    if (
        isinstance(error_type, str)
        and error_type in ERROR_TYPES
        and type(error_code) is int
        and isinstance(error.get("message"), str)
    ):
        context = error.get("context")
        return DaemonAPIError(
            code,
            message,
            error_type=error_type,
            error_code=error_code,
            context=context if isinstance(context, dict) else None,
        )
    return DaemonError(code, message)
