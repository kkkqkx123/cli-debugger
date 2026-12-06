"""Unit tests for the IPC transport layer (framing and endpoint resolution)."""

import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cli_debugger_daemon.errors import FrameError
from cli_debugger_daemon.protocol import MAX_FRAME_SIZE
from cli_debugger_daemon.transport import (
    FrameDecoder,
    connect_socket,
    default_socket_dir,
    frame_encode,
    read_token,
    resolve_project_socket_path,
    resolve_socket_path,
    resolve_token_path,
)


class FrameCodecTests(unittest.TestCase):
    def test_roundtrip(self):
        payload = {"id": 7, "command": "ping", "params": {"nested": [1, "a"]}}
        decoded = FrameDecoder().feed(frame_encode(payload))
        self.assertEqual(decoded, [payload])

    def test_unicode_roundtrip(self):
        payload = {"message": "héllo ✓"}
        decoded = FrameDecoder().feed(frame_encode(payload))
        self.assertEqual(decoded, [payload])

    def test_multiple_frames_in_single_chunk(self):
        frames = frame_encode({"id": 1}) + frame_encode({"id": 2})
        decoder = FrameDecoder()
        self.assertEqual([m["id"] for m in decoder.feed(frames)], [1, 2])

    def test_frame_split_across_chunks(self):
        frame = frame_encode({"id": 9, "command": "hello"})
        decoder = FrameDecoder()
        self.assertEqual(decoder.feed(frame[:3]), [])
        self.assertEqual(decoder.feed(frame[3:10]), [])
        messages = decoder.feed(frame[10:])
        self.assertEqual([m["id"] for m in messages], [9])

    def test_oversized_frame_raises(self):
        with self.assertRaises(FrameError):
            frame_encode({"pad": "x" * (MAX_FRAME_SIZE + 1)})

    def test_decoder_rejects_oversized_header(self):
        decoder = FrameDecoder()
        with self.assertRaises(FrameError):
            decoder.feed((MAX_FRAME_SIZE + 1).to_bytes(4, "big") + b"{}")

    def test_decoder_rejects_invalid_json(self):
        decoder = FrameDecoder()
        with self.assertRaises(FrameError):
            decoder.feed((3).to_bytes(4, "big") + b"{!!")

    def test_frame_encode_rejects_non_finite_numbers(self):
        with self.assertRaises(FrameError):
            frame_encode({"value": float("nan")})

    def test_frame_encode_rejects_non_serializable_values(self):
        with self.assertRaises(FrameError):
            frame_encode({"value": object()})


class SocketPathTests(unittest.TestCase):
    def test_explicit_path_passthrough(self):
        self.assertEqual(resolve_socket_path("/var/run/d.sock"), "/var/run/d.sock")

    def test_bare_name_expands_to_default_dir(self):
        path = resolve_socket_path("custom.sock")
        self.assertEqual(path, str(Path(default_socket_dir()) / "custom.sock"))

    def test_env_socket_path_wins(self):
        with mock.patch.dict(os.environ, {"CLI_DEBUGGER_SOCK": "/tmp/from-env.sock"}):
            self.assertEqual(resolve_socket_path(), "/tmp/from-env.sock")

    def test_env_project_expansion(self):
        with mock.patch.dict(
            os.environ,
            {"CLI_DEBUGGER_SOCK": "", "CLI_DEBUGGER_PROJECT": "My App"},
            clear=False,
        ):
            os.environ.pop("CLI_DEBUGGER_SOCK", None)
            path = resolve_socket_path()
        self.assertTrue(path.endswith("cli-debugger-my-app.sock"))
        self.assertIn(Path(default_socket_dir()), [Path(path).parent])

    def test_default_with_xdg_runtime_dir(self):
        with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": "/run/user/1000"}):
            os.environ.pop("CLI_DEBUGGER_SOCK", None)
            os.environ.pop("CLI_DEBUGGER_PROJECT", None)
            path = resolve_socket_path()
        self.assertEqual(path, "/run/user/1000/cli-debugger-daemon.sock")

    def test_default_without_xdg_uses_tmpdir_uid_dir(self):
        env = {"XDG_RUNTIME_DIR": "", "CLI_DEBUGGER_SOCK": "", "CLI_DEBUGGER_PROJECT": ""}
        with mock.patch.dict(os.environ, env, clear=False):
            os.environ.pop("XDG_RUNTIME_DIR", None)
            os.environ.pop("CLI_DEBUGGER_SOCK", None)
            os.environ.pop("CLI_DEBUGGER_PROJECT", None)
            path = resolve_socket_path()
        self.assertEqual(
            path,
            str(Path(tempfile.gettempdir()) / f"cli-debugger-{os.getuid()}" / "cli-debugger-daemon.sock"),
        )

    def test_project_slug_valid_and_invalid(self):
        self.assertEqual(
            resolve_project_socket_path("  web_service.2 "),
            str(Path(default_socket_dir()) / "cli-debugger-web_service.2.sock"),
        )
        with self.assertRaises(ValueError):
            resolve_project_socket_path("---")

    def test_project_slug_is_ascii_only(self):
        # Non-ASCII names slugify to an empty string and fall back, matching
        # resolveProjectSocketPath in src/ipc/transport.ts.
        with self.assertRaises(ValueError):
            resolve_project_socket_path("我的项目")


class TokenTests(unittest.TestCase):
    def test_token_path_is_socket_path_plus_suffix(self):
        self.assertEqual(resolve_token_path("/run/d.sock"), "/run/d.sock.token")

    def test_read_token_missing_file_returns_none(self):
        self.assertIsNone(read_token("/nonexistent/no-daemon.sock"))

    def test_read_token_reads_file_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            sock = str(Path(tmp) / "d.sock")
            Path(f"{sock}.token").write_text("abc123\n")
            self.assertEqual(read_token(sock), "abc123")


class ConnectSocketTests(unittest.TestCase):
    def test_regular_file_endpoint_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "not-a-socket"
            target.write_text("data")
            with self.assertRaises(ConnectionError):
                connect_socket(str(target))

    def test_missing_endpoint_reports_actionable_error(self):
        with self.assertRaises(FileNotFoundError) as ctx:
            connect_socket("/nonexistent/path.sock")
        self.assertIn("dap daemon start", str(ctx.exception))

    def test_live_unix_socket_connects(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "d.sock")
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                server.bind(path)
                server.listen(1)
                client = connect_socket(path, timeout=2.0)
                client.close()
            finally:
                server.close()


if __name__ == "__main__":
    unittest.main()
