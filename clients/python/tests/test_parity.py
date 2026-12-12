"""Parity guard tests for the Python daemon client.

Mirrors clients/python/PARITY.md. If a method listed in the parity matrix is
renamed or removed, update PARITY.md in the same change; these tests will
fail until the matrix and the client stay in sync.
"""

import inspect
import unittest

from cli_debugger_daemon.client import DaemonClient


class TestParityMatrix(unittest.TestCase):
    """Every entry declared in PARITY.md must exist on DaemonClient."""

    EXPECTED_METHODS = [
        # Control plane
        "ping",
        "status",
        "shutdown",
        # Session management
        "sessions",
        "debug",
        "attach",
        "stop",
        "state",
        # Event buffer / await semantics
        "latest_seq",
        "events",
        "wait_for_event",
        "await_stop",
        "await_cancel",
        "logpoint_continue",
        "output",
        # Inspection
        "threads",
        "stack",
        "locals",
        # Execution control
        "suspend",
        "resume",
        # Breakpoints
        "set_breakpoint",
        "remove_breakpoint",
        "breakpoints",
        # Metadata
        "version",
        "capabilities",
        # Escape hatch
        "invoke",
        # Transport helpers
        "last_seq",
        "on_close",
        "close",
    ]

    def test_matrix_methods_exist(self):
        for name in self.EXPECTED_METHODS:
            with self.subTest(method=name):
                self.assertTrue(
                    callable(getattr(DaemonClient, name, None)),
                    f"DaemonClient.{name} is missing; update clients/python/PARITY.md",
                )

    def test_matrix_properties_exist(self):
        """is_closed is exposed as a property, not a method (see PARITY.md)."""
        self.assertIsInstance(
            inspect.getattr_static(DaemonClient, "is_closed"),
            property,
        )

    def test_set_breakpoint_matches_ts_signature(self):
        """set_breakpoint mirrors TS setBreakpoint(location, condition?, type?, hitCount?)."""
        params = list(inspect.signature(DaemonClient.set_breakpoint).parameters)
        self.assertEqual(
            params,
            ["self", "location", "condition", "bp_type", "hit_count", "session_id"],
        )

    def test_connect_supports_connect_timeout_ms(self):
        """connect_timeout_ms (ms) overrides the deprecated connect_timeout (seconds)."""
        params = inspect.signature(DaemonClient.connect).parameters
        self.assertIn("connect_timeout_ms", params)
        self.assertIn("connect_timeout", params)


if __name__ == "__main__":
    unittest.main()
