"""Unit tests for DaemonClient against an in-process fake daemon."""

import datetime as dt
import socket
import sys
import threading
import time
import unittest
from unittest import mock
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cli_debugger_daemon.client import DaemonClient, client_deadline_ms
from cli_debugger_daemon.errors import DaemonAPIError, DaemonError
from cli_debugger_daemon.protocol import (
    INVOKE_FEATURE_REQUIREMENTS,
    INVOKE_METHOD_SPECS,
    INVOKE_METHODS,
    PROTOCOL_VERSION,
    _parse_iso_datetime,
)
from cli_debugger_daemon.transport import FrameDecoder, frame_encode


class FakeDaemon:
    """In-process fake daemon speaking the frame protocol over a socketpair."""

    def __init__(self, handler: Optional[Callable[[Dict[str, Any]], None]] = None) -> None:
        client_sock, server_sock = socket.socketpair()
        self.client_sock = client_sock
        self.sock = server_sock
        self._decoder = FrameDecoder()
        self._lock = threading.Lock()
        self._requests: List[Dict[str, Any]] = []
        self._stop = threading.Event()
        self.handler = handler
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()

    def _loop(self) -> None:
        self.sock.settimeout(0.05)
        while not self._stop.is_set():
            try:
                chunk = self.sock.recv(65536)
            except (socket.timeout, TimeoutError):
                continue
            except OSError:
                break
            if not chunk:
                break
            try:
                messages = self._decoder.feed(chunk)
            except Exception:
                break
            for message in messages:
                with self._lock:
                    self._requests.append(message)
                if self.handler is not None:
                    self.handler(message)
        self._drain()

    def _drain(self) -> None:
        # Serve any requests that arrive during shutdown with a failure.
        for message in list(self.requests()):
            self.respond(message["id"], ok=False, error={"code": "connection_closed", "message": "stopped"})

    def requests(self) -> List[Dict[str, Any]]:
        with self._lock:
            return list(self._requests)

    def last_request(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            return self._requests[-1] if self._requests else None

    def respond(
        self,
        request_id: int,
        ok: bool = True,
        result: Any = None,
        error: Optional[Dict[str, Any]] = None,
        seq: int = 0,
    ) -> None:
        response: Dict[str, Any] = {"id": request_id, "ok": ok, "seq": seq}
        if ok:
            response["result"] = result
        else:
            response["error"] = error or {"code": "internal_error", "message": "boom"}
        try:
            self.sock.sendall(frame_encode(response))
        except OSError:
            # Peer already gone; the fake daemon must not raise in its thread.
            pass

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2.0)
        try:
            self.sock.close()
        except OSError:
            pass
        try:
            self.client_sock.close()
        except OSError:
            pass


def make_client(handler: Optional[Callable[[Dict[str, Any]], None]] = None):
    fake = FakeDaemon(handler=handler)
    client = DaemonClient(fake.client_sock, request_timeout_ms=5000)
    return fake, client


class ClientDeadlineTests(unittest.TestCase):
    def test_deadline_outlives_server_wait(self):
        self.assertEqual(client_deadline_ms(0), 10000)
        self.assertEqual(client_deadline_ms(30000), 35000)
        self.assertEqual(client_deadline_ms(120000), 125000)


class InvokeWhitelistTests(unittest.TestCase):
    def test_whitelist_matches_protocol_spec(self):
        self.assertEqual(len(INVOKE_METHODS), 31)
        for name in ("threads", "stack", "suspend", "resume", "eval", "supportsPerf"):
            self.assertIn(name, INVOKE_METHODS)

    def test_feature_requirements_cover_gated_methods(self):
        self.assertEqual(len(INVOKE_METHODS), len(INVOKE_METHOD_SPECS))
        self.assertEqual(INVOKE_FEATURE_REQUIREMENTS["eval"], "eval")
        self.assertEqual(
            INVOKE_FEATURE_REQUIREMENTS["expandVariable"], "expandVariable"
        )
        self.assertEqual(
            INVOKE_FEATURE_REQUIREMENTS["getBreakpointInfo"],
            "extendedBreakpointInfo",
        )
        self.assertNotIn("threads", INVOKE_FEATURE_REQUIREMENTS)


class RequestRoundtripTests(unittest.TestCase):
    def test_result_decoding(self):
        result_payload = {
            "pong": True,
            "when": {"__date": "2026-12-06T10:00:00.000Z"},
            "big": {"__bigint": "9007199254740993"},
            "none": {"__undefined": True},
            "cyc": {"__cycle": True},
        }
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result=result_payload, seq=3)
        )
        try:
            result = client.request("ping")
            self.assertTrue(result["pong"])
            self.assertEqual(
                result["when"],
                dt.datetime(2026, 12, 6, 10, 0, 0, tzinfo=dt.timezone.utc),
            )
            self.assertEqual(result["big"], 9007199254740993)
            self.assertIsNone(result["none"])
            self.assertIsNone(result["cyc"])
            self.assertEqual(client.last_seq(), 0)  # no session-bound request
        finally:
            client.close()
            fake.close()

    def test_request_matches_response_id(self):
        seen: List[Dict[str, Any]] = []

        def handler(req):
            seen.append(req)
            if req["id"] == 1:
                fake.respond(req["id"], result={"late": True})
            # id 2 gets no response → timeout path

        fake, client = make_client(handler)
        try:
            first = client.request("ping")
            self.assertTrue(first["late"])
            with self.assertRaises(DaemonError) as ctx:
                client.request("ping", timeout_ms=100)
            self.assertEqual(ctx.exception.code, "timeout")
            self.assertEqual([r["id"] for r in seen], [1, 2])
        finally:
            client.close()
            fake.close()

    def test_error_response_raises_daemon_error(self):
        fake, client = make_client(
            lambda req: fake.respond(
                req["id"], ok=False, error={"code": "no_session", "message": "No active session"}
            )
        )
        try:
            with self.assertRaises(DaemonError) as ctx:
                client.request("await")
            self.assertEqual(ctx.exception.code, "no_session")
            self.assertNotIsInstance(ctx.exception, DaemonAPIError)
        finally:
            client.close()
            fake.close()

    def test_api_error_fields_are_restored(self):
        fake, client = make_client(
            lambda req: fake.respond(
                req["id"],
                ok=False,
                error={
                    "code": "internal_error",
                    "message": "socket read failed",
                    "errorType": "ConnectionError",
                    "errorCode": 2001,
                    "context": {"port": 5005},
                },
            )
        )
        try:
            with self.assertRaises(DaemonAPIError) as ctx:
                client.request("invoke", params={"method": "threads"})
            self.assertEqual(ctx.exception.error_type, "ConnectionError")
            self.assertEqual(ctx.exception.error_code, 2001)
            self.assertEqual(ctx.exception.context, {"port": 5005})
        finally:
            client.close()
            fake.close()

    def test_incomplete_api_error_payload_is_plain_daemon_error(self):
        fake, client = make_client(
            lambda req: fake.respond(
                req["id"],
                ok=False,
                error={
                    "code": "internal_error",
                    "message": "boom",
                    "errorType": "Bogus",
                    "errorCode": 1,
                },
            )
        )
        try:
            with self.assertRaises(DaemonError) as ctx:
                client.request("ping")
            self.assertNotIsInstance(ctx.exception, DaemonAPIError)
            self.assertEqual(ctx.exception.code, "internal_error")
        finally:
            client.close()
            fake.close()

    def test_iso_date_with_z_is_utc(self):
        parsed = _parse_iso_datetime("2026-12-06T10:00:00.000Z")
        self.assertEqual(parsed.tzinfo, dt.timezone.utc)
        self.assertEqual(parsed.hour, 10)


class HandshakeTests(unittest.TestCase):
    def test_handshake_success(self):
        captured: List[Dict[str, Any]] = []

        def handler(req):
            captured.append(req)
            fake.respond(req["id"], result={"protocolVersion": PROTOCOL_VERSION, "protocols": ["jdwp"]})

        fake, client = make_client(handler)
        try:
            client._handshake(None)
            self.assertEqual(captured[0]["command"], "hello")
            self.assertEqual(captured[0]["params"]["protocolVersion"], PROTOCOL_VERSION)
            self.assertNotIn("token", captured[0]["params"])
        finally:
            client.close()
            fake.close()

    def test_handshake_sends_token_when_present(self):
        def handler(req):
            fake.respond(req["id"], result={"protocolVersion": PROTOCOL_VERSION})

        fake, client = make_client(handler)
        try:
            client._handshake("secret-token")
            self.assertEqual(fake.last_request()["params"]["token"], "secret-token")
        finally:
            client.close()
            fake.close()

    def test_handshake_protocol_mismatch(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result={"protocolVersion": 99})
        )
        try:
            with self.assertRaises(DaemonError) as ctx:
                client._handshake(None)
            self.assertEqual(ctx.exception.code, "protocol_mismatch")
            self.assertFalse(client.is_closed)  # closing is the caller's duty
        finally:
            client.close()
            fake.close()

    def test_handshake_unauthorized(self):
        fake, client = make_client(
            lambda req: fake.respond(
                req["id"], ok=False, error={"code": "unauthorized", "message": "bad token"}
            )
        )
        try:
            with self.assertRaises(DaemonError) as ctx:
                client._handshake("wrong")
            self.assertEqual(ctx.exception.code, "unauthorized")
        finally:
            fake.close()


class WatermarkAndAwaitTests(unittest.TestCase):
    def test_await_records_watermark_and_reuses_it(self):
        stop_event = {"type": "breakpoint", "threadId": "t1", "location": "app.py:42"}
        call_count = {"n": 0}

        def handler(req):
            call_count["n"] += 1
            fake.respond(req["id"], result=stop_event, seq=42)

        fake, client = make_client(handler)
        try:
            stop = client.await_stop(timeout_ms=100, session_id="s1")
            self.assertEqual(stop, stop_event)
            self.assertEqual(client.last_seq("s1"), 42)

            client.await_stop(timeout_ms=100, session_id="s1")
            second = fake.requests()[-1]
            self.assertEqual(second["command"], "await")
            self.assertEqual(second["sessionId"], "s1")
            self.assertEqual(second["params"]["afterSeq"], 42)
        finally:
            client.close()
            fake.close()

    def test_explicit_after_seq_overrides_watermark(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result=None, seq=99)
        )
        try:
            client.await_stop(timeout_ms=100, session_id="s1", after_seq=7)
            self.assertEqual(fake.last_request()["params"]["afterSeq"], 7)
        finally:
            client.close()
            fake.close()

    def test_await_cancel_is_transparent(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result={"cancelled": True})
        )
        try:
            self.assertEqual(client.await_cancel(session_id="s1"), {"cancelled": True})
            self.assertEqual(fake.last_request()["command"], "awaitCancel")
        finally:
            client.close()
            fake.close()

    def test_non_await_response_does_not_advance_watermark(self):
        seen: List[Dict[str, Any]] = []

        def handler(req):
            seen.append(req)
            if req["command"] == "invoke":
                fake.respond(req["id"], result=[], seq=50)
            else:
                fake.respond(req["id"], result=None, seq=0)

        fake, client = make_client(handler)
        try:
            client.invoke("threads", session_id="s1")
            self.assertEqual(client.last_seq("s1"), 0)
            client.await_stop(timeout_ms=50, session_id="s1")
            await_request = [r for r in seen if r["command"] == "await"][-1]
            self.assertNotIn("afterSeq", await_request["params"])
        finally:
            client.close()
            fake.close()


class InvokeAndSugarTests(unittest.TestCase):
    def test_invoke_params_shape(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result=[{"id": "t1"}])
        )
        try:
            client.invoke("threads", session_id="s1")
            request = fake.last_request()
            self.assertEqual(request["command"], "invoke")
            self.assertEqual(request["params"], {"method": "threads"})
            self.assertEqual(request["sessionId"], "s1")

            client.invoke("locals", args=["t1", 2], session_id="s1")
            self.assertEqual(
                fake.last_request()["params"], {"method": "locals", "args": ["t1", 2]}
            )
        finally:
            client.close()
            fake.close()

    def test_sugar_methods_delegate_to_invoke(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result=None)
        )
        try:
            client.stack("t9", session_id="s1")
            self.assertEqual(
                fake.last_request()["params"], {"method": "stack", "args": ["t9"]}
            )
            client.set_breakpoint("app.py:10", session_id="s1")
            self.assertEqual(
                fake.last_request()["params"], {"method": "setBreakpoint", "args": ["app.py:10"]}
            )
            client.set_breakpoint("app.py:10", condition="i > 5", session_id="s1")
            self.assertEqual(
                fake.last_request()["params"],
                {"method": "setBreakpoint", "args": ["app.py:10", "i > 5"]},
            )
            # TS parity: setBreakpoint(location, condition?, type?, hitCount?)
            client.set_breakpoint(
                "app.py:10", condition="i > 5", bp_type="line", hit_count=3, session_id="s1"
            )
            self.assertEqual(
                fake.last_request()["params"],
                {"method": "setBreakpoint", "args": ["app.py:10", "i > 5", "line", 3]},
            )
            client.set_breakpoint("app.py:10", hit_count=2, session_id="s1")
            self.assertEqual(
                fake.last_request()["params"],
                {"method": "setBreakpoint", "args": ["app.py:10", "line", 2]},
            )
        finally:
            client.close()
            fake.close()

    def test_set_breakpoint_trailing_args_omitted(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result="bp-1")
        )
        try:
            # bp_type given without hit_count keeps position alignment
            client.set_breakpoint("app.py:10", bp_type="method-entry", session_id="s1")
            self.assertEqual(
                fake.last_request()["params"],
                {"method": "setBreakpoint", "args": ["app.py:10", "method-entry"]},
            )
            # condition without bp_type/hit_count keeps the legacy 2-arg form
            client.set_breakpoint("app.py:10", condition="x != None", session_id="s1")
            self.assertEqual(
                fake.last_request()["params"],
                {"method": "setBreakpoint", "args": ["app.py:10", "x != None"]},
            )
        finally:
            client.close()
            fake.close()

    def test_debug_encodes_config(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result={"sessionId": "s1"})
        )
        try:
            client.debug({"protocol": "jdwp", "port": 5005})
            request = fake.last_request()
            self.assertEqual(request["command"], "debug")
            self.assertEqual(request["params"]["config"]["port"], 5005)
        finally:
            client.close()
            fake.close()

    def test_datetime_params_encoded_as_tag(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result=None)
        )
        try:
            client.request(
                "x", params={"at": dt.datetime(2026, 1, 2, 3, 4, 5)}
            )
            self.assertEqual(
                fake.last_request()["params"]["at"], {"__date": "2026-01-02T03:04:05"}
            )
        finally:
            client.close()
            fake.close()

    def test_cyclic_params_encoded_as_cycle(self):
        fake, client = make_client(lambda req: fake.respond(req["id"], result=None))
        loop: Dict[str, Any] = {}
        loop["self"] = loop
        try:
            client.request("x", params={"loop": loop})
            params = fake.last_request()["params"]
            self.assertEqual(params["loop"], {"self": {"__cycle": True}})
        finally:
            client.close()
            fake.close()

    def test_non_finite_params_encoded_as_null(self):
        fake, client = make_client(lambda req: fake.respond(req["id"], result=None))
        try:
            client.request("x", params={"nan": float("nan"), "inf": float("inf")})
            params = fake.last_request()["params"]
            self.assertIsNone(params["nan"])
            self.assertIsNone(params["inf"])
        finally:
            client.close()
            fake.close()


class ConnectionLifecycleTests(unittest.TestCase):
    def test_closed_client_rejects_requests(self):
        fake, client = make_client()
        client.close()
        with self.assertRaises(DaemonError) as ctx:
            client.request("ping")
        self.assertEqual(ctx.exception.code, "connection_closed")
        fake.close()

    def test_connection_closed_fails_in_flight_requests(self):
        release = threading.Event()

        def handler(req):
            # Hold the response until the test closes the connection.
            release.wait(timeout=5.0)

        fake, client = make_client(handler)
        errors: List[Optional[Exception]] = []

        def call():
            try:
                client.request("ping", timeout_ms=5000)
                errors.append(None)
            except Exception as err:  # noqa: BLE001 - test collects any failure
                errors.append(err)

        worker = threading.Thread(target=call)
        worker.start()
        client.close()
        worker.join(timeout=5.0)
        release.set()
        fake.close()
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], DaemonError)
        assert errors[0] is not None
        self.assertEqual(errors[0].code, "connection_closed")

    def test_reader_eof_marks_client_closed(self):
        fake, client = make_client()
        closed: List[int] = []
        client.on_close(lambda: closed.append(1))
        try:
            # Close only the daemon side; the client reader observes EOF.
            fake.sock.close()
            deadline = time.time() + 2.0
            while time.time() < deadline and not client.is_closed:
                time.sleep(0.01)
            self.assertTrue(client.is_closed)
            with self.assertRaises(DaemonError) as ctx:
                client.request("ping", timeout_ms=1000)
            self.assertEqual(ctx.exception.code, "connection_closed")
            self.assertEqual(closed, [1])
        finally:
            client.close()
            fake.close()

    def test_close_is_idempotent(self):
        fake, client = make_client()
        client.close()
        client.close()
        self.assertTrue(client.is_closed)
        fake.close()

    def test_on_close_after_close_runs_immediately(self):
        fake, client = make_client()
        client.close()
        called: List[int] = []
        client.on_close(lambda: called.append(1))
        self.assertEqual(called, [1])
        fake.close()

    def test_shutdown_closes_connection(self):
        fake, client = make_client(
            lambda req: fake.respond(req["id"], result={"shuttingDown": True})
        )
        try:
            result = client.shutdown()
            self.assertTrue(result["shuttingDown"])
            self.assertTrue(client.is_closed)
        finally:
            fake.close()


class ClientConnectTests(unittest.TestCase):
    def test_connect_timeout_ms_overrides_seconds(self):
        """connect_timeout_ms (milliseconds) takes precedence over connect_timeout (seconds)."""
        with mock.patch(
            "cli_debugger_daemon.client.connect_socket"
        ) as mock_connect, mock.patch(
            "cli_debugger_daemon.client.read_token", return_value=None
        ), mock.patch.object(DaemonClient, "_handshake", return_value=None):
            mock_connect.return_value = socket.socket()
            client = DaemonClient.connect(
                "/tmp/cli-debugger-test.sock",
                connect_timeout=2.0,
                connect_timeout_ms=1500,
            )
        try:
            self.assertEqual(mock_connect.call_args.kwargs.get("timeout"), 1.5)
        finally:
            client.close()

    def test_connect_timeout_default_is_five_seconds(self):
        with mock.patch(
            "cli_debugger_daemon.client.connect_socket"
        ) as mock_connect, mock.patch(
            "cli_debugger_daemon.client.read_token", return_value=None
        ), mock.patch.object(DaemonClient, "_handshake", return_value=None):
            mock_connect.return_value = socket.socket()
            client = DaemonClient.connect("/tmp/cli-debugger-test.sock")
        try:
            self.assertEqual(mock_connect.call_args.kwargs.get("timeout"), 5.0)
        finally:
            client.close()


if __name__ == "__main__":
    unittest.main()
