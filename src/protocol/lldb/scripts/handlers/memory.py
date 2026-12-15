"""
Memory Handler
Handles reading and writing process memory
"""

import base64
import lldb
from typing import Any, Dict

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from utils.errors import LLDBError


def _resolve_address(state, params: Dict[str, Any]) -> int:
    """Resolve an absolute address from a number or a frame expression"""
    address = params.get("address")
    if address is not None:
        return int(address)

    expression = params.get("expression")
    if expression:
        thread_id = params.get("threadId")
        frame_index = int(params.get("frameIndex", 0) or 0)
        if thread_id:
            thread = state.get_thread_by_id(thread_id)
        else:
            thread = state.ensure_process().GetSelectedThread()
        if frame_index >= thread.GetNumFrames():
            raise LLDBError("FRAME_NOT_FOUND", f"Frame {frame_index} not found")
        frame = thread.GetFrameAtIndex(frame_index)
        value = frame.EvaluateExpression(expression)
        if not value.IsValid() or value.GetError().Fail():
            raise LLDBError("INVALID_INPUT", f"Cannot resolve address for '{expression}'")
        return value.GetValueAsUnsigned()

    raise LLDBError("INVALID_INPUT", "Memory operation requires an address or expression")


def _decode_write_data(data: str, data_format: str) -> bytes:
    """Decode the incoming payload according to its declared format"""
    if data_format == "hex":
        return bytes.fromhex(data)
    if data_format == "utf8":
        return data.encode("utf-8")
    return base64.b64decode(data)


class MemoryHandler:
    """Handler for memory read/write operations"""

    def __init__(self, state):
        self.state = state

    def handle_read_memory(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Read `size` bytes from an address and return them base64/hex encoded"""
        process = self.state.ensure_process()
        address = _resolve_address(self.state, params)
        size = int(params.get("size") or 0)
        if size <= 0:
            raise LLDBError("INVALID_INPUT", "Memory read requires a positive size")

        error = lldb.SBError()
        data = process.ReadMemory(address, size, error)
        if error.Fail() or data is None:
            raise LLDBError(
                "MEMORY_READ_FAILED",
                error.GetCString() or f"Failed to read {size} bytes at 0x{address:x}",
            )

        raw = data.encode("latin-1") if isinstance(data, str) else bytes(data)
        return {
            "address": address,
            "requestedSize": size,
            "bytesRead": len(raw),
            "data": base64.b64encode(raw).decode("ascii"),
            "hex": raw.hex(),
        }

    def handle_write_memory(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Write bytes to an address; payload is base64 (default), hex or utf8"""
        process = self.state.ensure_process()
        address = _resolve_address(self.state, params)

        data = params.get("data")
        if data is None:
            raise LLDBError("INVALID_INPUT", "Memory write requires data")

        data_format = params.get("format") or "base64"
        try:
            raw = _decode_write_data(data, data_format)
        except (ValueError, TypeError) as error:
            raise LLDBError("INVALID_INPUT", f"Invalid {data_format} payload: {error}")

        if len(raw) == 0:
            raise LLDBError("INVALID_INPUT", "Memory write requires non-empty data")

        error = lldb.SBError()
        written = process.WriteMemory(address, raw, error)
        if error.Fail():
            raise LLDBError(
                "MEMORY_WRITE_FAILED",
                error.GetCString() or f"Failed to write {len(raw)} bytes at 0x{address:x}",
            )

        return {"address": address, "bytesWritten": int(written)}
