"""Synchronous ``Debugger`` facade over the daemon IPC client.

A thin, dependency-free convenience layer mirroring the TS ``Debugger`` SDK
surface (snake_case naming). It owns an optional ``session_id`` and delegates
every command to :class:`~cli_debugger_daemon.client.DaemonClient`. The parity
matrix in ``clients/python/PARITY.md`` documents the method mapping; the
guards in ``tests/test_parity.py`` and ``tests/test_facade.py`` keep the
facade and the matrix in sync.
"""

from typing import Any, Dict, List, Optional

from .client import DaemonClient

__all__ = ["Debugger"]


class Debugger:
    """Synchronous high-level debugging facade (P2-8a minimal surface).

    Methods returning raw daemon payloads keep the daemon response shapes:
    callers consume plain dicts/lists, mirroring what ``DaemonClient``
    returns. Event polling is synchronous via :meth:`wait_for_stop` and
    ``DaemonClient.events``.
    """

    def __init__(self, client: DaemonClient, session_id: Optional[str] = None) -> None:
        self._client = client
        self._session_id = session_id

    @classmethod
    def connect(
        cls,
        socket_path: Optional[str] = None,
        request_timeout_ms: int = 30000,
        connect_timeout_ms: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> "Debugger":
        """Connect to the daemon and wrap it in a Debugger facade.

        ``connect_timeout_ms`` (milliseconds, preferred) overrides the
        deprecated second-based socket timeout inside ``DaemonClient.connect``.
        """
        client = DaemonClient.connect(
            socket_path,
            request_timeout_ms=request_timeout_ms,
            connect_timeout_ms=connect_timeout_ms,
        )
        return cls(client, session_id)

    # ── Session management ──────────────────────────────────────────────────

    @property
    def session_id(self) -> Optional[str]:
        return self._session_id

    def use_session(self, session_id: Optional[str]) -> "Debugger":
        """Point the facade at another daemon session (returns self)."""
        self._session_id = session_id
        return self

    def sessions(self) -> Any:
        return self._client.sessions()

    def launch(self, config: Dict[str, Any]) -> Dict[str, Any]:
        """Launch a target via the daemon and adopt the returned session."""
        result = self._client.debug(config)
        if isinstance(result, dict) and result.get("sessionId"):
            self._session_id = result["sessionId"]
        return result

    def attach(self, session_id: Optional[str] = None) -> Dict[str, Any]:
        """Attach to an existing daemon session and adopt it."""
        result = self._client.attach(session_id)
        if isinstance(result, dict) and result.get("sessionId"):
            self._session_id = result["sessionId"]
        elif session_id:
            self._session_id = session_id
        return result

    def stop(self, session_id: Optional[str] = None) -> Dict[str, Any]:
        return self._client.stop(session_id if session_id is not None else self._session_id)

    # ── Inspection ──────────────────────────────────────────────────────────

    def threads(self) -> Any:
        return self._client.threads(session_id=self._session_id)

    def stack(self, thread_id: Optional[str] = None) -> Any:
        return self._client.stack(thread_id, session_id=self._session_id)

    def locals(self, thread_id: Optional[str] = None, frame_index: int = 0) -> Any:
        return self._client.locals(
            thread_id, frame_index=frame_index, session_id=self._session_id
        )

    def state(self) -> Any:
        return self._client.state(session_id=self._session_id)

    def output(self) -> Dict[str, Any]:
        return self._client.output(session_id=self._session_id)

    def events(self, since: int = 0) -> Any:
        return self._client.events(since=since, session_id=self._session_id)

    def version(self) -> Any:
        return self._client.version(session_id=self._session_id)

    def capabilities(self) -> Any:
        return self._client.capabilities(session_id=self._session_id)

    # ── Execution control ───────────────────────────────────────────────────

    def pause(self, thread_id: Optional[str] = None) -> Any:
        return self._client.suspend(thread_id, session_id=self._session_id)

    def resume(self, thread_id: Optional[str] = None) -> Any:
        return self._client.resume(thread_id, session_id=self._session_id)

    # ── Breakpoints ─────────────────────────────────────────────────────────

    def breakpoint(
        self,
        location: str,
        condition: Optional[str] = None,
        bp_type: Optional[str] = None,
        hit_count: Optional[int] = None,
    ) -> Any:
        """Set a breakpoint, mirroring TS ``breakpoint(location, options)``."""
        return self._client.set_breakpoint(
            location,
            condition=condition,
            bp_type=bp_type,
            hit_count=hit_count,
            session_id=self._session_id,
        )

    def remove_breakpoint(self, breakpoint_id: str) -> Any:
        return self._client.remove_breakpoint(
            breakpoint_id, session_id=self._session_id
        )

    def breakpoints(self) -> Any:
        return self._client.breakpoints(session_id=self._session_id)

    # ── Waiting / evaluation ────────────────────────────────────────────────

    def wait_for_stop(
        self,
        timeout_ms: int = 30000,
        after_seq: Optional[int] = None,
        mode: str = "since",
    ) -> Optional[Dict[str, Any]]:
        """Wait for the next stop event (wraps ``DaemonClient.await_stop``)."""
        return self._client.await_stop(
            timeout_ms,
            session_id=self._session_id,
            after_seq=after_seq,
            mode=mode,
        )

    def evaluate(
        self,
        expression: str,
        thread_id: Optional[str] = None,
        frame_index: int = 0,
    ) -> Any:
        """Evaluate an expression via the invoke escape hatch."""
        args: List[Any] = [expression]
        if thread_id is not None:
            args.extend([thread_id, frame_index])
        return self._client.invoke("eval", args=args, session_id=self._session_id)

    # ── Lifecycle ───────────────────────────────────────────────────────────

    def terminate(self) -> None:
        """Stop the adopted session (if any) and close the connection."""
        if self._session_id is not None:
            try:
                self._client.stop(self._session_id)
            except Exception:
                # Best-effort cleanup: close() must always run.
                pass
        self.close()

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "Debugger":
        return self

    def __exit__(self, *_exc_info: object) -> None:
        self.close()
