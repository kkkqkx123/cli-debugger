"""Additional unit tests for the synchronous Debugger facade.

Complements test_facade.py: the connect() classmethod, inspection /
execution / breakpoint command pass-through with session injection, the
stop() default-session routing and terminate() best-effort cleanup.
"""

import sys
import unittest
from pathlib import Path
from typing import Any, Dict
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cli_debugger_daemon.client import DaemonClient
from cli_debugger_daemon.errors import DaemonAPIError
from cli_debugger_daemon.facade import Debugger

from .test_client import FakeDaemon


def echo(fake: FakeDaemon):
    """Handler that echoes {command, params, sessionId} back to the caller."""

    def handler(req: Dict[str, Any]) -> None:
        fake.respond(
            req["id"],
            result={
                "command": req["command"],
                "params": req.get("params"),
                "sessionId": req.get("sessionId"),
            },
        )

    return handler


def make_pair(session_id: Any = "s-default", handler=None):
    """Create (fake, dbg); when handler is omitted the echo handler is used."""
    fake = FakeDaemon()
    fake.handler = handler if handler is not None else echo(fake)
    client = DaemonClient(fake.client_sock, request_timeout_ms=5000)
    return fake, Debugger(client, session_id=session_id)


class FacadeConnectTests(unittest.TestCase):
    def test_connect_classmethod_wraps_daemon_client(self):
        fake = FakeDaemon(
            handler=lambda req: fake.respond(req["id"], result={"protocolVersion": 1})
        )
        with mock.patch.object(
            DaemonClient, "connect", return_value=DaemonClient(fake.client_sock)
        ):
            try:
                dbg = Debugger.connect("/tmp/daemon.sock", session_id="s9")
                self.assertEqual(dbg.session_id, "s9")
                dbg.close()
            finally:
                fake.close()

    def test_sessions_delegates_to_client(self):
        fake, dbg = make_pair()
        try:
            result = dbg.sessions()
            self.assertEqual(result["command"], "sessions")
            self.assertEqual(fake.last_request()["command"], "sessions")
        finally:
            dbg.close()
            fake.close()


class FacadeInspectionTests(unittest.TestCase):
    def setUp(self):
        self.fake, self.dbg = make_pair()

    def tearDown(self):
        self.dbg.close()
        self.fake.close()

    def test_threads_stack_locals_inject_session(self):
        result = self.dbg.threads()
        self.assertEqual(result["sessionId"], "s-default")

        result = self.dbg.stack("t1")
        self.assertEqual(result["sessionId"], "s-default")
        request = self.fake.last_request()
        self.assertEqual(request["params"]["args"], ["t1"])

        result = self.dbg.locals("t1", 3)
        self.assertEqual(result["sessionId"], "s-default")
        request = self.fake.last_request()
        self.assertEqual(request["params"]["args"], ["t1", 3])

    def test_state_output_events(self):
        self.assertEqual(self.dbg.state()["command"], "state")
        self.assertEqual(self.dbg.output()["command"], "output")
        self.assertEqual(self.dbg.events(since=3)["command"], "events")

    def test_version_capabilities(self):
        self.assertEqual(self.dbg.version()["command"], "invoke")
        request = self.fake.last_request()
        self.assertEqual(request["params"]["method"], "version")
        self.assertEqual(self.dbg.capabilities()["command"], "invoke")


class FacadeExecutionTests(unittest.TestCase):
    def setUp(self):
        self.fake, self.dbg = make_pair(session_id="s-exec")

    def tearDown(self):
        self.dbg.close()
        self.fake.close()

    def test_pause_and_resume_map_to_suspend_resume(self):
        self.dbg.pause("t1")
        request = self.fake.last_request()
        self.assertEqual(request["params"]["method"], "suspend")
        self.assertEqual(request["sessionId"], "s-exec")

        self.dbg.resume("t1")
        request = self.fake.last_request()
        self.assertEqual(request["params"]["method"], "resume")

    def test_breakpoint_pass_through_and_removal(self):
        self.dbg.breakpoint("App.java:42", condition="x > 1", bp_type="line", hit_count=2)
        request = self.fake.last_request()
        self.assertEqual(request["params"]["method"], "setBreakpoint")
        self.assertEqual(request["params"]["args"], ["App.java:42", "x > 1", "line", 2])
        self.assertEqual(request["sessionId"], "s-exec")

        self.dbg.remove_breakpoint("bp-1")
        request = self.fake.last_request()
        self.assertEqual(request["params"]["method"], "removeBreakpoint")

        self.dbg.breakpoints()
        request = self.fake.last_request()
        self.assertEqual(request["params"]["method"], "breakpoints")


class FacadeLifecycleTests(unittest.TestCase):
    def test_stop_uses_current_session_when_none_given(self):
        fake, dbg = make_pair()
        try:
            result = dbg.stop()
            self.assertEqual(result["sessionId"], "s-default")
            result = dbg.stop("s-explicit")
            self.assertEqual(result["sessionId"], "s-explicit")
        finally:
            dbg.close()
            fake.close()

    def test_terminate_stops_session_and_closes_even_on_error(self):
        fake, dbg = make_pair()

        def failing(req: Dict[str, Any]) -> None:
            fake.respond(
                req["id"],
                ok=False,
                error={
                    "code": "debugger.internal",
                    "message": "stop failed",
                    "errorType": "InternalError",
                    "errorCode": 5001,
                },
            )

        fake.handler = failing
        try:
            dbg.terminate()
            self.assertTrue(dbg._client.is_closed)
        except DaemonAPIError:
            self.fail("terminate must swallow session stop failures")
        finally:
            fake.close()

    def test_terminate_without_session_only_closes(self):
        fake = FakeDaemon(handler=lambda req: fake.respond(req["id"], result={}))
        client = DaemonClient(fake.client_sock)
        dbg = Debugger(client)
        try:
            dbg.terminate()
            self.assertTrue(client.is_closed)
            self.assertEqual(len(fake.requests()), 0)
        finally:
            fake.close()

    def test_use_session_changes_routing(self):
        fake, dbg = make_pair()
        try:
            dbg.use_session("s2")
            self.assertEqual(dbg.session_id, "s2")
            dbg.threads()
            self.assertEqual(fake.last_request()["sessionId"], "s2")
            dbg.use_session(None)
            self.assertIsNone(dbg.session_id)
        finally:
            dbg.close()
            fake.close()

    def test_facade_context_manager_closes_connection(self):
        fake, dbg = make_pair()
        try:
            with dbg:
                self.assertFalse(dbg._client.is_closed)
            self.assertTrue(dbg._client.is_closed)
        finally:
            fake.close()


if __name__ == "__main__":
    unittest.main()
