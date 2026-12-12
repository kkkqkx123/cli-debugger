"""cli_debugger_daemon - Python client for the cli-debugger daemon IPC.

Pure standard-library implementation of the daemon IPC protocol (version 1),
documented in the repository at ``docs/guides/daemon-ipc-protocol.md``.
"""

from .client import DaemonClient
from .errors import DaemonAPIError, DaemonError, FrameError
from .facade import Debugger
from .protocol import (
    INVOKE_FEATURE_REQUIREMENTS,
    INVOKE_METHOD_SPECS,
    INVOKE_METHODS,
    PROTOCOL_VERSION,
)
from .transport import (
    connect_socket,
    default_socket_dir,
    read_token,
    resolve_socket_path,
    resolve_token_path,
)

__all__ = [
    "DaemonClient",
    "Debugger",
    "DaemonAPIError",
    "DaemonError",
    "FrameError",
    "INVOKE_FEATURE_REQUIREMENTS",
    "INVOKE_METHOD_SPECS",
    "INVOKE_METHODS",
    "PROTOCOL_VERSION",
    "connect_socket",
    "default_socket_dir",
    "read_token",
    "resolve_socket_path",
    "resolve_token_path",
]

__version__ = "0.1.0"
