"""
Signal Handler
Handles per-signal stop / pass / notify / ignore policy
"""

import lldb
import signal as pysignal
from typing import Any, Dict

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from utils.errors import LLDBError


class SignalHandler:
    """Handler for signal policy operations"""

    def __init__(self, state):
        self.state = state

    def _resolve_signal(self, signal: Any) -> int:
        if isinstance(signal, bool):
            raise LLDBError("INVALID_INPUT", f"Unknown signal: {signal}")
        if isinstance(signal, int):
            return int(signal)
        text = str(signal).strip().upper()
        if text.isdigit():
            return int(text)
        if not text.startswith("SIG"):
            text = "SIG" + text
        value = getattr(pysignal, text, None)
        if value is None:
            raise LLDBError("INVALID_INPUT", f"Unknown signal: {signal}")
        return int(value)

    def handle_signal_policy(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Apply a stop/pass/notify/ignore policy for one signal"""
        process = self.state.ensure_process()
        unix_signals = process.GetUnixSignals()
        if unix_signals is None or not unix_signals.IsValid():
            raise LLDBError(
                "SIGNAL_UNSUPPORTED",
                "Signal control is not available for this process",
            )

        signo = self._resolve_signal(params.get("signal"))
        action = str(params.get("action") or "stop").lower()

        if action == "stop":
            unix_signals.SetShouldStop(signo, True)
            unix_signals.SetShouldNotify(signo, True)
            unix_signals.SetShouldSuppress(signo, False)
        elif action == "pass":
            unix_signals.SetShouldStop(signo, False)
            unix_signals.SetShouldNotify(signo, False)
            unix_signals.SetShouldSuppress(signo, False)
        elif action == "notify":
            unix_signals.SetShouldStop(signo, False)
            unix_signals.SetShouldNotify(signo, True)
            unix_signals.SetShouldSuppress(signo, False)
        elif action == "ignore":
            unix_signals.SetShouldStop(signo, False)
            unix_signals.SetShouldNotify(signo, False)
            unix_signals.SetShouldSuppress(signo, True)
        else:
            raise LLDBError("INVALID_INPUT", f"Unknown signal action: {action}")

        return {"signal": str(params.get("signal")), "action": action}
