"""Tests for the synchronous Debugger facade (clients/python/PARITY.md P2-8a)."""

import unittest
from typing import Any, Dict, Optional

from cli_debugger_daemon.client import DaemonClient
from cli_debugger_daemon.facade import Debugger

from .test_client import FakeDaemon


def make_debugger(handler=None):
    fake = FakeDaemon(handler=handler)
    client = DaemonClient(fake.client_sock, request_timeout_ms=5000)
    return fake, Debugger(client)


class FacadeSessionTests(unittest.TestCase):
    def test_launch_adopts_returned_session(self):
        fake, dbg = make_debugger(
            lambda req: fake.respond(req["id"], result={"sessionId": "s1"})
        )
        try:
            result = dbg.launch({"protocol": "jdwp", "port": 5005})
            self.assertEqual(result["sessionId"], "s1")
            self.assertEqual(dbg.session_id, "s1")
            self.assertEqual(fake.last_request()["command"], "debug")
        finally:
            dbg.close()
            fake.close()

    def test_attach_adopts_explicit_session(self):
        fake, dbg = make_debugger(
            lambda req: fake.respond(req["id"], result={})
        )
        try:
            dbg.attach("s9")
            self.assertEqual(dbg.session_id, "s9")
        finally:
            dbg.close()
            fake.close()

    def test_use_session_scopes_followup_commands(self):
        fake, dbg = make_debugger(
            lambda req: fake.respond(req["id"], result=[])
        )
        try:
            dbg.use_session("s2").threads()
            request = fake.last_request()
            self.assertEqual(request["command"], "invoke")
            self.assertEqual(request["params"], {"method": "threads"})
            self.assertEqual(request["sessionId"], "s2")
        finally:
            dbg.close()
            fake.close()


class FacadeCommandTests(unittest.TestCase):
    def test_breakpoint_delegates_with_args(self):
        fake, dbg = make_debugger(
            lambda req: fake.respond(req["id"], result="bp-1")
        )
        try:
            dbg.use_session("s1")
            dbg.breakpoint("app.py:10", condition="i > 5", bp_type="line", hit_count=3)
            request = fake.last_request()
            self.assertEqual(request["params"], {
                "method": "setBreakpoint",
                "args": ["app.py:10", "i > 5", "line", 3],
            })
            self.assertEqual(request["sessionId"], "s1")
        finally:
            dbg.close()
            fake.close()

    def test_wait_for_stop_encodes_await(self):
        fake, dbg = make_debugger(
            lambda req: fake.respond(req["id"], result=None)
        )
        try:
            dbg.use_session("s1")
            result = dbg.wait_for_stop(timeout_ms=5000, after_seq=7)
            self.assertIsNone(result)
            request = fake.last_request()
            self.assertEqual(request["command"], "await")
            self.assertEqual(request["params"]["timeoutMs"], 5000)
            self.assertEqual(request["params"]["afterSeq"], 7)
            self.assertEqual(request["sessionId"], "s1")
        finally:
            dbg.close()
            fake.close()

    def test_evaluate_uses_invoke_escape_hatch(self):
        fake, dbg = make_debugger(
            lambda req: fake.respond(req["id"], result={"value": 4, "type": "int"})
        )
        try:
            dbg.use_session("s1")
            dbg.evaluate("count + 1", thread_id="t1", frame_index=0)
            request = fake.last_request()
            self.assertEqual(request["command"], "invoke")
            self.assertEqual(
                request["params"], {"method": "eval", "args": ["count + 1", "t1", 0]}
            )
        finally:
            dbg.close()
            fake.close()

    def test_terminate_stops_session_then_closes(self):
        commands: list = []

        def handler(req: Dict[str, Any]) -> None:
            commands.append(req["command"])
            fake.respond(req["id"], result={})

        fake, dbg = make_debugger(handler)
        try:
            dbg.use_session("s1")
            dbg.terminate()
            self.assertIn("stop", commands)
            self.assertTrue(dbg._client.is_closed)
        finally:
            fake.close()

    def test_context_manager_closes(self):
        fake, dbg = make_debugger(lambda req: fake.respond(req["id"], result={}))
        with dbg:
            pass
        self.assertTrue(dbg._client.is_closed)
        fake.close()


if __name__ == "__main__":
    unittest.main()
