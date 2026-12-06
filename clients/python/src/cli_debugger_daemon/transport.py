"""IPC transport: framing, endpoint resolution and socket connection.

Mirrors ``src/ipc/transport.ts`` for POSIX platforms. Windows named pipes
are not supported by this client and raise ``NotImplementedError``.
"""

from __future__ import annotations

import json
import os
import re
import socket
import stat
import tempfile
from pathlib import Path
from typing import Any, List, Optional

from .errors import FrameError
from .protocol import (
    DEFAULT_SOCKET_NAME,
    ENV_PROJECT,
    ENV_RUNTIME_DIR,
    ENV_SOCKET_PATH,
    HEADER_SIZE,
    MAX_FRAME_SIZE,
)


class FrameDecoder:
    """Stateful streaming decoder for length-prefixed JSON frames.

    Feed each received chunk into :meth:`feed`; returns the decoded
    payloads of all complete frames contained in the accumulated bytes.
    """

    def __init__(self) -> None:
        self._buffer = b""

    def feed(self, chunk: bytes) -> List[Any]:
        self._buffer += chunk
        messages: List[Any] = []
        while len(self._buffer) >= HEADER_SIZE:
            length = int.from_bytes(self._buffer[:HEADER_SIZE], "big")
            if length > MAX_FRAME_SIZE:
                self._buffer = b""
                raise FrameError(f"IPC frame exceeds maximum size: {length} bytes")
            if len(self._buffer) < HEADER_SIZE + length:
                break
            body = self._buffer[HEADER_SIZE : HEADER_SIZE + length]
            self._buffer = self._buffer[HEADER_SIZE + length :]
            try:
                messages.append(json.loads(body.decode("utf-8")))
            except (UnicodeDecodeError, json.JSONDecodeError) as err:
                self._buffer = b""
                raise FrameError(f"Invalid IPC frame payload: {err}") from err
        return messages


def frame_encode(payload: Any) -> bytes:
    """Encode a JSON-serializable payload into a complete frame.

    ``allow_nan=False`` keeps the payload valid JSON: the daemon parses frames
    with ``JSON.parse``, which rejects ``NaN``/``Infinity`` and would drop the
    connection. Non-serializable values surface as ``FrameError`` instead of a
    bare ``TypeError``.
    """
    try:
        body = json.dumps(
            payload, separators=(",", ":"), ensure_ascii=False, allow_nan=False
        ).encode("utf-8")
    except (TypeError, ValueError) as err:
        raise FrameError(f"IPC frame payload is not JSON-serializable: {err}") from err
    if len(body) > MAX_FRAME_SIZE:
        raise FrameError(f"IPC frame exceeds maximum size: {len(body)} bytes")
    return len(body).to_bytes(HEADER_SIZE, "big") + body


def default_socket_dir() -> str:
    """Default directory for daemon sockets.

    Prefers the user-private XDG runtime directory; otherwise creates a
    per-user directory (mode 0700) under the system temp directory.
    """
    xdg = os.environ.get(ENV_RUNTIME_DIR, "")
    if xdg:
        return xdg
    uid = getattr(os, "getuid", lambda: "user")()
    directory = Path(tempfile.gettempdir()) / f"cli-debugger-{uid}"
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory.chmod(0o700)
    except OSError:
        return tempfile.gettempdir()
    return str(directory)


def _project_slug(project: str) -> str:
    # Must stay byte-for-byte compatible with ``resolveProjectSocketPath`` in
    # ``src/ipc/transport.ts``: only ASCII letters/digits/._- survive, so both
    # clients resolve the same endpoint for the same project name.
    slug = re.sub(r"[^a-z0-9._-]+", "-", project.strip().lower())
    return slug.strip("-")


def resolve_project_socket_path(project: str) -> str:
    """Derive a project-scoped daemon endpoint (POSIX)."""
    slug = _project_slug(project)
    if not slug:
        raise ValueError("Project name must contain at least one letter or digit")
    return str(Path(default_socket_dir()) / f"cli-debugger-{slug}.sock")


def resolve_socket_path(raw: Optional[str] = None) -> str:
    """Resolve the IPC endpoint path (POSIX semantics).

    - Empty input falls back to ``CLI_DEBUGGER_SOCK``, then
      ``CLI_DEBUGGER_PROJECT``, then the platform default.
    - A bare name (no path separators) is expanded into the default directory.
    """
    if os.name == "nt":
        raise NotImplementedError(
            "The Python client supports POSIX Unix domain sockets only; "
            "Windows named pipes are not implemented"
        )

    if raw:
        if "/" in raw or "\\" in raw:
            return raw
        return str(Path(default_socket_dir()) / raw)

    env_path = os.environ.get(ENV_SOCKET_PATH, "")
    if env_path:
        return env_path

    env_project = os.environ.get(ENV_PROJECT, "")
    if env_project:
        try:
            return resolve_project_socket_path(env_project)
        except ValueError:
            pass

    return str(Path(default_socket_dir()) / DEFAULT_SOCKET_NAME)


def resolve_token_path(socket_path: str) -> str:
    """Token file path next to the daemon endpoint (POSIX: ``<socket>.token``)."""
    return f"{resolve_socket_path(socket_path)}.token"


def read_token(socket_path: str) -> Optional[str]:
    """Read the daemon authentication token file, if present."""
    try:
        text = Path(resolve_token_path(socket_path)).read_text(encoding="utf-8")
    except (FileNotFoundError, PermissionError, NotADirectoryError):
        return None
    return text.strip() or None


def connect_socket(path: str, timeout: Optional[float] = None) -> socket.socket:
    """Connect to a Unix domain socket endpoint.

    Validates that the endpoint is a socket file (never a regular file)
    before connecting, mirroring the daemon's own path checks.
    """
    if os.name == "nt":
        raise NotImplementedError(
            "The Python client supports POSIX Unix domain sockets only"
        )
    try:
        mode = os.stat(path).st_mode
    except FileNotFoundError as err:
        raise FileNotFoundError(
            f"No daemon endpoint at {path}; start it with: dap daemon start"
        ) from err
    if not stat.S_ISSOCK(mode):
        raise ConnectionError(f"IPC endpoint {path} exists but is not a socket")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        if timeout is not None:
            sock.settimeout(timeout)
        sock.connect(path)
    except OSError:
        sock.close()
        raise
    sock.settimeout(None)
    return sock
