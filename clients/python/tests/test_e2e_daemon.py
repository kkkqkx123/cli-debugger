"""End-to-end tests against a real daemon built from dist/daemon/standalone.js.

Skipped automatically when Node.js or the build output is unavailable.
Run ``npm run build`` at the repository root first, then:

    python -m unittest clients.python.tests.test_e2e_daemon -v
"""

import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cli_debugger_daemon import DaemonClient, PROTOCOL_VERSION
from cli_debugger_daemon.errors import DaemonError

REPO_ROOT = Path(__file__).resolve().parents[3]
STANDALONE = REPO_ROOT / "dist" / "daemon" / "standalone.js"


def daemon_available() -> bool:
    return shutil.which("node") is not None and STANDALONE.is_file()


@unittest.skipUnless(daemon_available(), "node or dist/daemon/standalone.js not available")
class EndToEndTests(unittest.TestCase):
    process: subprocess.Popen
    workdir: Path
    socket_path: Path

    @classmethod
    def setUpClass(cls):
        cls.workdir = Path(tempfile.mkdtemp(prefix="cli-debugger-pye2e-"))
        cls.socket_path = cls.workdir / "daemon.sock"
        log_path = cls.workdir / "daemon.log"
        with log_path.open("ab") as log:
            cls.process = subprocess.Popen(
                [
                    shutil.which("node"),
                    str(STANDALONE),
                    "--socket",
                    str(cls.socket_path),
                    "--idle-timeout",
                    "120000",
                ],
                stdout=log,
                stderr=log,
                cwd=str(REPO_ROOT),
            )
        deadline = time.time() + 15
        while time.time() < deadline:
            if cls.socket_path.exists() and (cls.workdir / "daemon.sock.token").exists():
                return
            if cls.process.poll() is not None:
                break
            time.sleep(0.1)
        log_text = log_path.read_text(errors="replace") if log_path.exists() else ""
        raise RuntimeError(
            f"daemon did not become ready; exit={cls.process.poll()}; log:\n{log_text}"
        )

    @classmethod
    def tearDownClass(cls):
        if cls.process.poll() is None:
            cls.process.terminate()
            try:
                cls.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cls.process.kill()
        shutil.rmtree(cls.workdir, ignore_errors=True)

    def test_full_lifecycle(self):
        client = DaemonClient.connect(socket_path=str(self.socket_path))
        try:
            ping = client.ping()
            self.assertTrue(ping["pong"])
            self.assertEqual(ping["pid"], self.process.pid)

            status = client.status()
            self.assertEqual(status["protocolVersion"], PROTOCOL_VERSION)
            self.assertIn("jdwp", status["protocols"])
            self.assertEqual(status["sessions"], [])

            self.assertEqual(client.sessions(), [])
            self.assertEqual(client.latest_seq(), 0)

            with self.assertRaises(DaemonError) as ctx:
                client.request("definitely-not-a-command")
            self.assertEqual(ctx.exception.code, "unknown_command")

            with self.assertRaises(DaemonError) as ctx:
                client.await_stop(timeout_ms=100)
            self.assertEqual(ctx.exception.code, "no_session")
        finally:
            client.close()

    def test_shutdown_stops_daemon_and_cleans_token(self):
        client = DaemonClient.connect(socket_path=str(self.socket_path))
        result = client.shutdown()
        self.assertTrue(result["shuttingDown"])
        client.close()

        self.assertEqual(self.process.wait(timeout=10), 0)
        self.assertFalse((self.workdir / "daemon.sock.token").exists())


if __name__ == "__main__":
    unittest.main()
