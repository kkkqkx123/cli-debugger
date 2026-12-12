"""Unit tests for DaemonClient error paths and convenience commands.

Complements test_client.py: timeout handling, connection-loss fan-out,
structured APIError decoding, send failures, close-handler semantics and
the per-command request shapes.
"""

import socket
import sys
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Dict
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cli_debugger_daemon.client import COMMAND_SEQ, COMMAND_STATE, DaemonClient
from cli_debugger_daemon.errors import DaemonAPIError, DaemonError

from .test_client import FakeDaemon, make_client


class NeverRespondHandler:
    """Handler that records requests but never answers them."""

    def __init__(self) -> None:
        self.requests: list = []

    def __call__(self, message: Dict[str, Any]) -> None:
        self.requests.append(message)


class OneWayBrokenSock:
    """Fake socket whose sendall always fails while recv stays alive."""

    def __init__(self) -> None:
        self._keep = threading.Event()

    def sendall(self, _data: bytes) -> None:
        raise OSError("pipe broken")

    def recv(self, _size: int) -> bytes:
        # Keep the reader thread alive so _closed stays False.
        self._keep.wait(timeout=2.0)
        return b""

    def shutdown(self, _how: int) -> None:
        pass

    def close(self) -> None:
        self._keep.set()


class RequestTimeoutTests(unittest.TestCase):
    def test_request_times_out_when_daemon_never_responds(self):
        handler = NeverRespondHandler()
        fake, client = make_client(handler=handler)
        try:
            with self.assertRaises(DaemonError) as ctx:
                client.request("ping", timeout_ms=80)
            self.assertEqual(ctx.exception.code, "timeout")
            self.assertIn("timed out", str(ctx.exception))
        finally:
            client.close()
            fake.close()

    def test_send_failure_cleans_up_pending_slot(self):
        client = DaemonClient(OneWayBrokenSock(), request_timeout_ms=5000)
        try:
            with self.assertRaises(DaemonError) as ctx:
                client.ping()
            self.assertEqual(ctx.exception.code, "connection_closed")
            self.assertIn("pipe broken", str(ctx.exception))
            # The failed request slot must have been released.
            self.assertEqual(client._pending, {})
        finally:
            client.close()

    def test_request_after_close_fails_immediately(self):
        fake, client = make_client()
        client.close()
        fake.close()
        with self.assertRaises(DaemonError) as ctx:
            client.ping()
        self.assertEqual(ctx.exception.code, "connection_closed")

    def test_send_frame_after_close_raises_connection_closed(self):
        fake, client = make_client()
        try:
            client.close()
            with self.assertRaises(DaemonError) as ctx:
                client._send_frame({"id": 1, "command": "ping"})
            self.assertEqual(ctx.exception.code, "connection_closed")
        finally:
            fake.close()


class SettleTests(unittest.TestCase):
    def test_lost_response_raises_connection_closed(self):
        fake, client = make_client()
        try:
            with self.assertRaises(DaemonError) as ctx:
                client._settle(None, "ping")
            self.assertEqual(ctx.exception.code, "connection_closed")
            self.assertIn("was lost", str(ctx.exception))
        finally:
            client.close()
            fake.close()

    def test_malformed_response_raises_internal_error(self):
        fake, client = make_client()
        try:
            with self.assertRaises(DaemonError) as ctx:
                client._settle({"id": 1, "ok": False}, "ping")
            self.assertEqual(ctx.exception.code, "internal_error")
            self.assertIn("Malformed response", str(ctx.exception))
        finally:
            client.close()
            fake.close()

    def test_structured_api_error_is_decoded(self):
        holder: list = []
        fake, client = make_client(handler=None)
        holder.append(fake)
        fake.handler = lambda req: fake.respond(
            req["id"],
            ok=False,
            error={
                "code": "debugger.unsupported_command",
                "message": "eval is not supported",
                "errorType": "CommandError",
                "errorCode": 3003,
                "context": {"protocol": "jdwp"},
            },
        )
        try:
            with self.assertRaises(DaemonAPIError) as ctx:
                client.version()
            self.assertEqual(ctx.exception.error_type, "CommandError")
            self.assertEqual(ctx.exception.error_code, 3003)
            self.assertEqual(ctx.exception.context, {"protocol": "jdwp"})
        finally:
            client.close()
            fake.close()

    def test_partial_error_payload_stays_plain_daemon_error(self):
        fake, client = make_client()
        fake.handler = lambda req: fake.respond(
            req["id"],
            ok=False,
            error={"code": "weird", "errorType": "Bogus", "errorCode": "NaN"},
        )
        try:
            with self.assertRaises(DaemonError) as ctx:
                client.version()
            self.assertNotIsInstance(ctx.exception, DaemonAPIError)
            self.assertEqual(ctx.exception.code, "weird")
        finally:
            client.close()
            fake.close()


class ConnectionLossTests(unittest.TestCase):
    def test_inflight_requests_fail_when_daemon_closes_the_stream(self):
        fake, client = make_client()
        try:
            # shutdown() wakes the blocked reader thread; close() alone would not.
            client._sock.shutdown(socket.SHUT_RDWR)
            deadline = 2.0
            waited = 0.0
            while not client.is_closed and waited < deadline:
                waited += 0.05
                time.sleep(0.05)
            self.assertTrue(client.is_closed)
        finally:
            client.close()
            fake.close()

    def test_close_fails_pending_requests_immediately(self):
        holder: list = []
        fake, client = make_client(handler=None)
        holder.append(fake)
        fake.handler = lambda req: None  # Keep the request hanging.
        result: Dict[str, Any] = {}

        def issuer():
            try:
                client.ping()
            except DaemonError as err:
                result["code"] = err.code

        import threading

        thread = threading.Thread(target=issuer, daemon=True)
        thread.start()
        import time

        time.sleep(0.1)
        client.close()
        thread.join(timeout=2.0)
        self.assertEqual(result.get("code"), "connection_closed")
        fake.close()


class CloseHandlerTests(unittest.TestCase):
    def test_handler_runs_once_on_close(self):
        fake, client = make_client()
        calls: list = []
        client.on_close(lambda: calls.append("closed"))
        try:
            client.close()
            client.close()  # Idempotent: handler must not run again.
        finally:
            fake.close()
        self.assertEqual(calls, ["closed"])

    def test_handler_registered_after_close_runs_immediately(self):
        fake, client = make_client()
        client.close()
        fake.close()
        calls: list = []
        client.on_close(lambda: calls.append("late"))
        self.assertEqual(calls, ["late"])

    def test_handler_exceptions_are_swallowed(self):
        fake, client = make_client()
        client.close()
        fake.close()

        def broken():
            raise RuntimeError("handler boom")

        client.on_close(broken)  # Must not raise.
        calls: list = []
        client.on_close(lambda: calls.append("ok"))
        self.assertEqual(calls, ["ok"])


class ConnectCleanupTests(unittest.TestCase):
    def test_handshake_failure_closes_the_socket(self):
        pair = socket.socketpair()
        fake_server = pair[1]
        with mock.patch(
            "cli_debugger_daemon.client.connect_socket", return_value=pair[0]
        ), mock.patch("cli_debugger_daemon.client.read_token", return_value=None):
            with mock.patch.object(DaemonClient, "_handshake", side_effect=DaemonError("timeout", "no hello")):
                with self.assertRaises(DaemonError):
                    DaemonClient.connect("/nonexistent/daemon.sock")
        # The client side of the pair must have been released.
        with self.assertRaises(OSError):
            pair[0].sendall(b"x")
        fake_server.close()


class ConnectTimeoutOverrideTests(unittest.TestCase):
    def test_connect_timeout_ms_overrides_seconds(self):
        captured: Dict[str, Any] = {}

        def fake_connect_socket(path: Any, timeout: float = 5.0):
            captured["timeout"] = timeout
            raise OSError("no daemon here")

        with mock.patch(
            "cli_debugger_daemon.client.connect_socket", side_effect=fake_connect_socket
        ), mock.patch("cli_debugger_daemon.client.resolve_socket_path", return_value="/tmp/x"):
            with self.assertRaises(OSError):
                DaemonClient.connect("/tmp/x", connect_timeout_ms=1234)
        self.assertAlmostEqual(captured["timeout"], 1.234)


class ConvenienceCommandTests(unittest.TestCase):
    """Each sugar method must send exactly the documented IPC command."""

    def setUp(self):
        holder: list = []
        self.fake, self.client = make_client(handler=None)
        holder.append(self.fake)
        self.fake.handler = lambda req: self.fake.respond(
            req["id"], result={"command": req["command"], "params": req.get("params")}
        )

    def tearDown(self):
        self.client.close()
        self.fake.close()

    def assert_command(self, result: Dict[str, Any], command: str, params: Any = None) -> None:
        self.assertEqual(result["command"], command)
        if params is None:
            self.assertIsNone(result["params"])
        else:
            self.assertEqual(result["params"], params)

    def test_ping_status_and_sessions(self):
        self.assert_command(self.client.ping(timeout_ms=1000), "ping")
        self.assert_command(self.client.status(timeout_ms=1000), "status")
        self.assert_command(self.client.sessions(), "sessions")

    def test_latest_seq_reads_result_and_defaults_to_zero(self):
        self.fake.handler = lambda req: self.fake.respond(req["id"], result={"seq": 7})
        self.assertEqual(self.client.latest_seq(), 7)
        self.fake.handler = lambda req: self.fake.respond(req["id"], result="not-a-dict")
        self.assertEqual(self.client.latest_seq(), 0)

    def test_state_forward_s_active_thread_and_frame(self):
        result = self.client.state(active_thread_id="t1", active_frame_index=2)
        self.assert_command(
            result, COMMAND_STATE, {"activeThreadId": "t1", "activeFrameIndex": 2}
        )

    def test_state_without_params_sends_no_params(self):
        self.assert_command(self.client.state(), COMMAND_STATE, None)

    def test_events_wait_for_event_and_output(self):
        self.assert_command(self.client.events(since=5), "events", {"since": 5})
        self.assert_command(self.client.wait_for_event(timeout_ms=25), "waitForEvent", {"timeoutMs": 25})
        self.assert_command(self.client.output(), "output")

    def test_await_stop_applies_session_watermark(self):
        self.client._last_seq["s1"] = 41
        self.client.await_stop(timeout_ms=10, session_id="s1")
        request = self.fake.last_request()
        self.assertEqual(request["command"], "await")
        self.assertEqual(request["params"]["afterSeq"], 41)

    def test_await_stop_explicit_after_seq_wins(self):
        self.client._last_seq["s1"] = 41
        self.client.await_stop(timeout_ms=10, session_id="s1", after_seq=99)
        request = self.fake.last_request()
        self.assertEqual(request["params"]["afterSeq"], 99)

    def test_await_cancel_and_logpoint_continue(self):
        self.assert_command(self.client.await_cancel(), "awaitCancel")
        self.assert_command(self.client.logpoint_continue("t1"), "logpointContinue", {"threadId": "t1"})

    def test_invoke_sugar_methods(self):
        self.assert_command(self.client.threads(), "invoke", {"method": "threads"})
        self.assert_command(self.client.stack("t1"), "invoke", {"method": "stack", "args": ["t1"]})
        self.assert_command(
            self.client.locals("t1", 2), "invoke", {"method": "locals", "args": ["t1", 2]}
        )
        self.assert_command(self.client.suspend("t1"), "invoke", {"method": "suspend", "args": ["t1"]})
        self.assert_command(self.client.suspend(), "invoke", {"method": "suspend", "args": []})
        self.assert_command(self.client.resume("t1"), "invoke", {"method": "resume", "args": ["t1"]})
        self.assert_command(
            self.client.remove_breakpoint("bp-9"),
            "invoke",
            {"method": "removeBreakpoint", "args": ["bp-9"]},
        )
        self.assert_command(self.client.breakpoints(), "invoke", {"method": "breakpoints"})
        self.assert_command(self.client.version(), "invoke", {"method": "version"})
        self.assert_command(self.client.capabilities(), "invoke", {"method": "capabilities"})

    def test_shutdown_requests_then_closes(self):
        self.fake.handler = lambda req: self.fake.respond(req["id"], result={"ok": True})
        result = self.client.shutdown()
        self.assertEqual(result, {"ok": True})
        self.assertEqual(self.fake.last_request()["command"], "shutdown")
        self.assertTrue(self.client.is_closed)

    def test_latest_seq_command_name(self):
        self.client.latest_seq()
        self.assertEqual(self.fake.last_request()["command"], COMMAND_SEQ)


class MalformedStreamTests(unittest.TestCase):
    def test_desynchronized_stream_marks_client_closed(self):
        fake, client = make_client()
        try:
            # A huge declared frame length sent by the daemon side must trip
            # the client decoder and stop the reader thread.
            fake.sock.sendall((1 << 30).to_bytes(4, "big"))
            deadline = 2.0
            waited = 0.0
            while not client.is_closed and waited < deadline:
                waited += 0.05
                time.sleep(0.05)
            self.assertTrue(client.is_closed)
        finally:
            client.close()
            fake.close()


class ContextManagerTests(unittest.TestCase):
    def test_client_closes_on_context_exit(self):
        fake, client = make_client()
        with client:
            self.assertFalse(client.is_closed)
        self.assertTrue(client.is_closed)
        fake.close()


if __name__ == "__main__":
    unittest.main()
