"""Error types for the daemon IPC client."""

from __future__ import annotations

from typing import Any, Dict, Optional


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
    """Build the appropriate DaemonError from an IPC ``error`` object."""
    code = str(error.get("code", "internal_error"))
    message = str(error.get("message", ""))
    if "errorType" in error or "errorCode" in error or "context" in error:
        return DaemonAPIError(
            code,
            message,
            error_type=error.get("errorType"),
            error_code=error.get("errorCode"),
            context=error.get("context"),
        )
    return DaemonError(code, message)
