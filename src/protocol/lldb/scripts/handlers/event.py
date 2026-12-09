"""
Event Handler
Handles debug event operations
"""

import lldb
import time
from typing import Any, Dict, Optional

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from utils.converters import get_process_state, get_event_type


class EventHandler:
    """Handler for event-related operations"""

    def __init__(self, state):
        self.state = state

    def handle_wait_for_event(
        self, params: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        """Wait for a debug event"""
        timeout = params.get("timeout", 30)

        process = self.state.ensure_process()

        # Skip transient "still running" transitions: resuming always emits
        # a running state-change first, but callers wait for the stop that
        # needs attention (breakpoint, step, signal, exit). The deadline
        # caps the total wait across skipped transitions.
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            event = lldb.SBEvent()
            # SWIG exposes the timeout as uint32, so truncate the float.
            if not self.state.listener.WaitForEventForBroadcasterWithType(
                int(remaining),
                process.GetBroadcaster(),
                lldb.SBProcess.eBroadcastBitStateChanged,
                event,
            ):
                return None
            if process.GetState() == lldb.eStateRunning:
                continue
            return self._event_to_dict(event)

    def _event_to_dict(self, event: lldb.SBEvent) -> Dict[str, Any]:
        """Convert event to dict"""
        stream = lldb.SBStream()
        # Newer lldb requires an explicit stream for the description.
        event.GetDescription(stream)
        return {
            "type": get_event_type(event),
            "state": get_process_state(self.state.process),
            "description": stream.GetData() or "",
        }
