"""Request/response client for the daemon IPC protocol.

Mirrors the behavior of the TypeScript reference implementation
(``src/daemon/client.ts``): id-matched requests, per-request timeouts,
per-session sequence watermarks and await deadlines that outlive the
server-side wait. A background reader thread dispatches responses so
long-running ``await`` requests can be cancelled from another thread.
"""

from __future__ import annotations

import itertools
import socket
import threading
from typing import Any, Callable, Dict, List, Optional

from .errors import DaemonError, error_from_response
from .protocol import (
    AWAIT_MODE_SINCE,
    COMMAND_ATTACH,
    COMMAND_AWAIT,
    COMMAND_AWAIT_CANCEL,
    COMMAND_DEBUG,
    COMMAND_EVENTS,
    COMMAND_HELLO,
    COMMAND_INVOKE,
    COMMAND_LOGPOINT_CONTINUE,
    COMMAND_OUTPUT,
    COMMAND_PING,
    COMMAND_SEQ,
    COMMAND_SESSIONS,
    COMMAND_SHUTDOWN,
    COMMAND_STATE,
    COMMAND_STOP,
    COMMAND_STATUS,
    COMMAND_WAIT_FOR_EVENT,
    PROTOCOL_VERSION,
    decode_value,
    encode_value,
)
from .transport import (
    FrameDecoder,
    connect_socket,
    frame_encode,
    read_token,
    resolve_socket_path,
)


def client_deadline_ms(timeout_ms: float) -> float:
    """Client-side deadline for await requests.

    The client timer must outlive the server-side wait; otherwise a normal
    no-event result races the client timeout and is misreported.
    """
    return max(timeout_ms + 5000, 10000)


class _Pending:
    """In-flight request slot waiting for its matching response."""

    __slots__ = ("event", "response", "session_id", "is_await")

    def __init__(self, session_id: Optional[str], is_await: bool) -> None:
        self.event = threading.Event()
        self.response: Optional[Dict[str, Any]] = None
        self.session_id = session_id
        self.is_await = is_await


class DaemonClient:
    """Thin, thread-safe client for the cli-debugger daemon IPC."""

    def __init__(self, sock: socket.socket, request_timeout_ms: int = 30000) -> None:
        self._sock = sock
        self._send_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._pending: Dict[int, _Pending] = {}
        self._ids = itertools.count(1)
        self._request_timeout_ms = request_timeout_ms
        self._last_seq: Dict[str, int] = {}
        self._closed = False
        self._close_lock = threading.Lock()
        self._close_notified = False
        self._close_handlers: List[Callable[[], None]] = []
        self._decoder = FrameDecoder()
        self._reader = threading.Thread(
            target=self._reader_loop, name="cli-debugger-daemon-reader", daemon=True
        )
        self._reader.start()

    # ── Construction ────────────────────────────────────────────────────────

    @classmethod
    def connect(
        cls,
        socket_path: Optional[str] = None,
        request_timeout_ms: int = 30000,
        connect_timeout: float = 5.0,
        connect_timeout_ms: Optional[int] = None,
    ) -> "DaemonClient":
        """Connect to a running daemon and perform the hello handshake.

        The authentication token is read from the token file next to the
        endpoint when present (see ``read_token``).

        Args:
            socket_path: Daemon endpoint; resolved via ``resolve_socket_path``
                when omitted.
            request_timeout_ms: Per-request timeout in milliseconds.
            connect_timeout: Deprecated socket connect timeout in SECONDS;
                kept for backward compatibility. Prefer ``connect_timeout_ms``.
                Ignored when both are given.
            connect_timeout_ms: Socket connect timeout in milliseconds
                (default: 5000).
        """
        path = resolve_socket_path(socket_path)
        if connect_timeout_ms is not None:
            connect_timeout = connect_timeout_ms / 1000.0
        sock = connect_socket(path, timeout=connect_timeout)
        try:
            client = cls(sock, request_timeout_ms=request_timeout_ms)
        except Exception:
            sock.close()
            raise
        token = read_token(path)
        try:
            client._handshake(token)
        except Exception:
            client.close()
            raise
        return client

    def _handshake(self, token: Optional[str]) -> None:
        params: Dict[str, Any] = {"protocolVersion": PROTOCOL_VERSION}
        if token:
            params["token"] = token
        result = self.request(COMMAND_HELLO, params=params, timeout_ms=5000)
        if not isinstance(result, dict) or result.get("protocolVersion") != PROTOCOL_VERSION:
            raise DaemonError(
                "protocol_mismatch",
                "Daemon protocol version does not match client version "
                f"{PROTOCOL_VERSION}. Restart the daemon.",
            )

    # ── Core request path ───────────────────────────────────────────────────

    def request(
        self,
        command: str,
        params: Optional[Dict[str, Any]] = None,
        session_id: Optional[str] = None,
        timeout_ms: Optional[float] = None,
    ) -> Any:
        """Send a command and wait for its response (decoded result).

        Raises ``DaemonError`` on timeout, connection loss or an ``ok:false``
        response (``DaemonAPIError`` when structured APIError fields exist).
        """
        if self._closed:
            raise DaemonError("connection_closed", "Daemon connection closed")
        timeout = self._request_timeout_ms if timeout_ms is None else timeout_ms
        request_id = next(self._ids)
        pending = _Pending(session_id, is_await=(command == COMMAND_AWAIT))
        with self._pending_lock:
            self._pending[request_id] = pending

        payload: Dict[str, Any] = {"id": request_id, "command": command}
        if params is not None:
            payload["params"] = encode_value(params)
        if session_id is not None:
            payload["sessionId"] = session_id

        try:
            self._send_frame(payload)
        except Exception:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise

        if not pending.event.wait(timeout / 1000.0):
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise DaemonError("timeout", f"Daemon request '{command}' timed out")
        return self._settle(pending.response, command)

    def _settle(self, response: Optional[Dict[str, Any]], command: str) -> Any:
        if response is None:
            raise DaemonError("connection_closed", f"Daemon request '{command}' was lost")
        if response.get("ok") is True:
            return decode_value(response.get("result"))
        error = response.get("error")
        if isinstance(error, dict):
            raise error_from_response(error)
        raise DaemonError("internal_error", f"Malformed response for '{command}'")

    def _send_frame(self, payload: Dict[str, Any]) -> None:
        frame = frame_encode(payload)
        with self._send_lock:
            if self._closed:
                raise DaemonError("connection_closed", "Daemon connection closed")
            try:
                self._sock.sendall(frame)
            except OSError as err:
                raise DaemonError("connection_closed", str(err)) from err

    # ── Reader thread ───────────────────────────────────────────────────────

    def _reader_loop(self) -> None:
        try:
            while not self._closed:
                try:
                    chunk = self._sock.recv(65536)
                except (OSError, ValueError):
                    break
                if not chunk:
                    break
                try:
                    messages = self._decoder.feed(chunk)
                except Exception:
                    break
                for message in messages:
                    self._dispatch(message)
        finally:
            # The peer closed or the stream desynchronized: mark the client
            # closed so later requests fail immediately instead of waiting for
            # the request timeout (matches TS onClose behavior).
            self._closed = True
            self._fail_pending()
            self._notify_closed()

    def _dispatch(self, message: Dict[str, Any]) -> None:
        request_id = message.get("id")
        if not isinstance(request_id, int):
            return
        with self._pending_lock:
            pending = self._pending.pop(request_id, None)
        if pending is None:
            return
        seq = message.get("seq")
        if isinstance(seq, int) and pending.session_id and pending.is_await:
            self._last_seq[pending.session_id] = max(
                self._last_seq.get(pending.session_id, 0), seq
            )
        pending.response = message
        pending.event.set()

    def _fail_pending(self) -> None:
        with self._pending_lock:
            pendings = list(self._pending.values())
            self._pending.clear()
        for pending in pendings:
            pending.response = {
                "id": 0,
                "ok": False,
                "error": {"code": "connection_closed", "message": "Daemon connection closed"},
                "seq": 0,
            }
            pending.event.set()

    # ── Lifecycle ───────────────────────────────────────────────────────────

    @property
    def is_closed(self) -> bool:
        return self._closed

    def last_seq(self, session_id: Optional[str] = None) -> int:
        """Highest event-buffer sequence watermark observed (all or per session)."""
        if session_id is not None:
            return self._last_seq.get(session_id, 0)
        return max(self._last_seq.values()) if self._last_seq else 0

    def on_close(self, handler: Callable[[], None]) -> None:
        """Register a callback invoked once when the connection closes.

        Mirrors the TypeScript ``onClose`` hook. When the client is already
        closed the handler runs immediately so callers never miss the event;
        handler exceptions are swallowed to keep the close path clean.
        """
        with self._close_lock:
            if not self._close_notified:
                self._close_handlers.append(handler)
                return
        try:
            handler()
        except Exception:
            pass

    def _notify_closed(self) -> None:
        with self._close_lock:
            if self._close_notified:
                return
            self._close_notified = True
            handlers = list(self._close_handlers)
            self._close_handlers.clear()
        for handler in handlers:
            try:
                handler()
            except Exception:
                pass

    def close(self) -> None:
        """Close the connection; in-flight requests fail immediately.

        Idempotent. Even when the reader already detected EOF and flipped
        ``_closed``, the socket is still released here so the descriptor is
        not leaked; the current thread is never joined.
        """
        self._closed = True
        try:
            self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass
        self._fail_pending()
        reader = self._reader
        if reader.is_alive() and reader is not threading.current_thread():
            reader.join(timeout=1.0)
        self._notify_closed()

    def __enter__(self) -> "DaemonClient":
        return self

    def __exit__(self, *_exc_info: object) -> None:
        self.close()

    # ── Daemon-level commands ───────────────────────────────────────────────

    def ping(self, timeout_ms: Optional[float] = None) -> Dict[str, Any]:
        return self.request(COMMAND_PING, timeout_ms=timeout_ms)

    def status(self, timeout_ms: Optional[float] = None) -> Dict[str, Any]:
        return self.request(COMMAND_STATUS, timeout_ms=timeout_ms)

    def shutdown(self) -> Dict[str, Any]:
        """Stop the daemon and close this connection (mirrors TS shutdown)."""
        try:
            return self.request(COMMAND_SHUTDOWN)
        finally:
            self.close()

    def sessions(self) -> Any:
        return self.request(COMMAND_SESSIONS)

    def debug(self, config: Dict[str, Any]) -> Dict[str, Any]:
        """Launch a target in the daemon and create a session (binds this connection)."""
        return self.request(COMMAND_DEBUG, params={"config": config})

    def attach(self, session_id: Optional[str] = None) -> Dict[str, Any]:
        """Bind an existing daemon session to this connection."""
        return self.request(COMMAND_ATTACH, session_id=session_id)

    def stop(self, session_id: Optional[str] = None) -> Dict[str, Any]:
        return self.request(COMMAND_STOP, session_id=session_id)

    # ── Session-level commands ──────────────────────────────────────────────

    def state(
        self,
        active_thread_id: Optional[str] = None,
        active_frame_index: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {}
        if active_thread_id is not None:
            params["activeThreadId"] = active_thread_id
        if active_frame_index is not None:
            params["activeFrameIndex"] = active_frame_index
        return self.request(COMMAND_STATE, params=params or None, session_id=session_id)

    def latest_seq(self, session_id: Optional[str] = None) -> int:
        result = self.request(COMMAND_SEQ, session_id=session_id)
        if isinstance(result, dict) and isinstance(result.get("seq"), int):
            return result["seq"]
        return 0

    def events(self, since: int = 0, session_id: Optional[str] = None) -> Any:
        return self.request(COMMAND_EVENTS, params={"since": since}, session_id=session_id)

    def wait_for_event(
        self, timeout_ms: int = 0, session_id: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        return self.request(
            COMMAND_WAIT_FOR_EVENT, params={"timeoutMs": timeout_ms}, session_id=session_id
        )

    def await_stop(
        self,
        timeout_ms: int = 30000,
        session_id: Optional[str] = None,
        after_seq: Optional[int] = None,
        mode: str = AWAIT_MODE_SINCE,
    ) -> Optional[Dict[str, Any]]:
        """Wait for the next stop event (breakpoint hit, pause, exception...).

        With ``mode="since"`` and a known session the client-side watermark is
        applied when no explicit ``after_seq`` is given, mirroring the
        TypeScript client.
        """
        params: Dict[str, Any] = {"timeoutMs": timeout_ms, "mode": mode}
        if after_seq is not None:
            params["afterSeq"] = after_seq
        elif mode == AWAIT_MODE_SINCE and session_id is not None:
            watermark = self._last_seq.get(session_id)
            if watermark:
                params["afterSeq"] = watermark
        return self.request(
            COMMAND_AWAIT,
            params=params,
            session_id=session_id,
            timeout_ms=client_deadline_ms(timeout_ms),
        )

    def await_cancel(self, session_id: Optional[str] = None) -> Dict[str, Any]:
        return self.request(COMMAND_AWAIT_CANCEL, session_id=session_id)

    def logpoint_continue(
        self, thread_id: Optional[str] = None, session_id: Optional[str] = None
    ) -> Dict[str, Any]:
        params = {"threadId": thread_id} if thread_id is not None else None
        return self.request(
            COMMAND_LOGPOINT_CONTINUE, params=params, session_id=session_id
        )

    def output(self, session_id: Optional[str] = None) -> Dict[str, Any]:
        return self.request(COMMAND_OUTPUT, session_id=session_id)

    def invoke(
        self,
        method: str,
        args: Optional[list] = None,
        session_id: Optional[str] = None,
    ) -> Any:
        """Invoke a whitelisted session-client method (transparent pass-through)."""
        params: Dict[str, Any] = {"method": method}
        if args is not None:
            params["args"] = args
        return self.request(COMMAND_INVOKE, params=params, session_id=session_id)

    # ── High-frequency invoke sugar ─────────────────────────────────────────

    def threads(self, session_id: Optional[str] = None) -> Any:
        return self.invoke("threads", session_id=session_id)

    def stack(self, thread_id: str, session_id: Optional[str] = None) -> Any:
        return self.invoke("stack", args=[thread_id], session_id=session_id)

    def locals(
        self, thread_id: str, frame_index: int = 0, session_id: Optional[str] = None
    ) -> Any:
        return self.invoke(
            "locals", args=[thread_id, frame_index], session_id=session_id
        )

    def suspend(
        self, thread_id: Optional[str] = None, session_id: Optional[str] = None
    ) -> Any:
        return self.invoke(
            "suspend", args=[thread_id] if thread_id is not None else [], session_id=session_id
        )

    def resume(
        self, thread_id: Optional[str] = None, session_id: Optional[str] = None
    ) -> Any:
        return self.invoke(
            "resume", args=[thread_id] if thread_id is not None else [], session_id=session_id
        )

    def set_breakpoint(
        self,
        location: str,
        condition: Optional[str] = None,
        bp_type: Optional[str] = None,
        hit_count: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> Any:
        """Create a breakpoint, mirroring the TS ``setBreakpoint`` signature
        (``setBreakpoint(location, condition?, type?, hitCount?)``).

        ``hit_count`` maps to the exact-nth-hit condition ``=<n>``; ``bp_type``
        uses the TS breakpoint type names (``"line"``, ``"method-entry"``,
        ``"exception"``, ...). Trailing unset arguments are omitted so
        protocols without type/hit-count support keep receiving the short
        call form; ``hit_count`` without ``bp_type`` falls back to
        ``bp_type="line"`` so positional arguments stay aligned.
        """
        if hit_count is not None and bp_type is None:
            bp_type = "line"
        args: List[Any] = [location]
        if condition is not None:
            args.append(condition)
        if bp_type is not None:
            args.append(bp_type)
        if hit_count is not None:
            args.append(hit_count)
        return self.invoke("setBreakpoint", args=args, session_id=session_id)

    def remove_breakpoint(
        self, breakpoint_id: str, session_id: Optional[str] = None
    ) -> Any:
        return self.invoke("removeBreakpoint", args=[breakpoint_id], session_id=session_id)

    def breakpoints(self, session_id: Optional[str] = None) -> Any:
        return self.invoke("breakpoints", session_id=session_id)

    def version(self, session_id: Optional[str] = None) -> Any:
        return self.invoke("version", session_id=session_id)

    def capabilities(self, session_id: Optional[str] = None) -> Any:
        return self.invoke("capabilities", session_id=session_id)
