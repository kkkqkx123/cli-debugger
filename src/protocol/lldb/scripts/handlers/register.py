"""
Register Handler
Handles register inspection and writing operations
"""

import lldb
from typing import Any, Dict, List

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from utils.errors import LLDBError


class RegisterHandler:
    """Handler for register-related operations"""

    def __init__(self, state):
        self.state = state

    def handle_registers(self, params: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Get register sets for a frame"""
        thread_id = params.get("threadId")
        frame_index = params.get("frameIndex", 0)

        thread = self.state.get_thread_by_id(thread_id)

        if frame_index >= thread.GetNumFrames():
            raise LLDBError("FRAME_NOT_FOUND", f"Frame {frame_index} not found")

        frame = thread.GetFrameAtIndex(frame_index)
        register_sets = frame.GetRegisters()

        result = []
        for i in range(register_sets.GetSize()):
            # Get register set as SBValue
            reg_set_value = register_sets.GetValueAtIndex(i)

            registers = []
            for j in range(reg_set_value.GetNumChildren()):
                reg = reg_set_value.GetChildAtIndex(j)
                registers.append({
                    "name": reg.GetName() or f"reg_{j}",
                    "value": reg.GetValue() or "",
                    "type": reg.GetType().GetName() if reg.GetType() else None,
                    "size": reg.GetByteSize(),
                })

            result.append({
                "name": reg_set_value.GetName() or f"set_{i}",
                "registers": registers,
            })

        return result

    def handle_write_register(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Write a value into a named register in the given frame"""
        thread_id = params.get("threadId")
        frame_index = params.get("frameIndex", 0)
        name = params.get("name")
        value = params.get("value")

        if not name:
            raise LLDBError("INVALID_INPUT", "Register name is required")
        if value is None:
            raise LLDBError("INVALID_INPUT", "Register value is required")

        thread = self.state.get_thread_by_id(thread_id)
        if frame_index >= thread.GetNumFrames():
            raise LLDBError("FRAME_NOT_FOUND", f"Frame {frame_index} not found")

        frame = thread.GetFrameAtIndex(frame_index)
        register_sets = frame.GetRegisters()

        previous = None
        target_reg = None
        for i in range(register_sets.GetSize()):
            reg_set_value = register_sets.GetValueAtIndex(i)
            for j in range(reg_set_value.GetNumChildren()):
                reg = reg_set_value.GetChildAtIndex(j)
                if (reg.GetName() or "") == name:
                    target_reg = reg
                    previous = reg.GetValue()
                    break
            if target_reg is not None:
                break

        if target_reg is None:
            raise LLDBError("REGISTER_NOT_FOUND", f"Register {name} not found")

        # LLDB API drift: modern bindings return a bool, older ones return an
        # SBError. Handle both so we surface a guided error either way.
        write_result = target_reg.SetValueFromCString(str(value))
        if hasattr(write_result, "Fail"):
            if write_result.Fail():
                detail = write_result.GetCString() or f"Failed to write register {name}"
                raise LLDBError("REGISTER_WRITE_FAILED", detail)
        elif write_result is False:
            raise LLDBError("REGISTER_WRITE_FAILED", f"Failed to write register {name}")

        return {
            "name": name,
            "value": target_reg.GetValue() or str(value),
            "previousValue": previous,
        }
