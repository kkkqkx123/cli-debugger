"""
Watchpoint Handler
Handles hardware data watchpoints (monitor reads/writes to an address or variable)
"""

import lldb
from typing import Any, Dict, List

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from utils.errors import LLDBError


class WatchpointHandler:
    """Handler for hardware watchpoint operations"""

    def __init__(self, state):
        self.state = state

    def _to_dict(self, wp: lldb.SBWatchpoint, read: bool = False, write: bool = True) -> Dict[str, Any]:
        """Convert an SBWatchpoint to a serializable dict"""
        return {
            "id": f"lldb_wp_{wp.GetID()}",
            "internalId": wp.GetID(),
            "address": wp.GetWatchAddress(),
            "size": wp.GetWatchSize(),
            "read": bool(read),
            "write": bool(write),
            "hitCount": wp.GetHitCount(),
            "enabled": wp.IsEnabled(),
        }

    def handle_set_watchpoint(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Create a watchpoint from an address or a variable expression"""
        target = self.state.ensure_target()

        size = int(params.get("size") or 4)
        read = bool(params.get("read", False))
        write = bool(params.get("write", True))
        address = params.get("address")
        expression = params.get("expression")
        thread_id = params.get("threadId")
        frame_index = int(params.get("frameIndex", 0) or 0)

        if address is None and expression:
            if thread_id:
                thread = self.state.get_thread_by_id(thread_id)
            else:
                process = self.state.ensure_process()
                thread = process.GetSelectedThread()
            if frame_index >= thread.GetNumFrames():
                raise LLDBError("FRAME_NOT_FOUND", f"Frame {frame_index} not found")
            frame = thread.GetFrameAtIndex(frame_index)
            value = frame.EvaluateExpression(expression)
            if not value.IsValid():
                raise LLDBError(
                    "WATCHPOINT_FAILED",
                    f"Cannot evaluate watch expression: {expression}",
                )
            error = value.GetError()
            if error.Fail():
                raise LLDBError(
                    "WATCHPOINT_FAILED",
                    error.GetCString() or f"Cannot evaluate watch expression: {expression}",
                )
            address = value.GetValueAsUnsigned()

        if address is None:
            raise LLDBError("INVALID_INPUT", "Watchpoint requires an address or expression")

        if size <= 0 or size > 8:
            raise LLDBError("INVALID_INPUT", "Watchpoint size must be between 1 and 8 bytes")

        error = lldb.SBError()
        watchpoint = target.WatchAddress(int(address), size, read, write, error)
        if error.Fail() or watchpoint is None or not watchpoint.IsValid():
            raise LLDBError(
                "WATCHPOINT_FAILED",
                error.GetCString() or "Failed to create watchpoint",
            )

        return self._to_dict(watchpoint, read=read, write=write)

    def handle_watchpoints(self, params: Dict[str, Any]) -> List[Dict[str, Any]]:
        """List all watchpoints"""
        target = self.state.ensure_target()
        result: List[Dict[str, Any]] = []
        for index in range(target.GetNumWatchpoints()):
            watchpoint = target.GetWatchpointAtIndex(index)
            if watchpoint.IsValid():
                result.append(self._to_dict(watchpoint))
        return result

    def handle_remove_watchpoint(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Delete a watchpoint by its bridge id (lldb_wp_<n>) or internal id"""
        target = self.state.ensure_target()

        raw_id = params.get("id")
        if raw_id is None:
            raise LLDBError("INVALID_INPUT", "Watchpoint id required")

        if isinstance(raw_id, str) and raw_id.startswith("lldb_wp_"):
            internal_id = int(raw_id[len("lldb_wp_"):])
        else:
            internal_id = int(raw_id)

        if not target.DeleteWatchpoint(internal_id):
            raise LLDBError("WATCHPOINT_NOT_FOUND", f"Watchpoint {raw_id} not found")

        return {"success": True}
