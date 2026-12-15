"""
Disassemble Handler
Handles disassembling instructions around a frame or a start address
"""

import lldb
from typing import Any, Dict, List

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from utils.errors import LLDBError


class DisassembleHandler:
    """Handler for disassembly operations"""

    def __init__(self, state):
        self.state = state

    def _resolve_start(self, params: Dict[str, Any]) -> int:
        """Resolve the start address from an explicit value or the current frame PC"""
        start = params.get("startAddress")
        if start is not None:
            return int(start)

        thread_id = params.get("threadId")
        frame_index = int(params.get("frameIndex", 0) or 0)
        if thread_id:
            thread = self.state.get_thread_by_id(thread_id)
        else:
            thread = self.state.ensure_process().GetSelectedThread()
        if frame_index >= thread.GetNumFrames():
            raise LLDBError("FRAME_NOT_FOUND", f"Frame {frame_index} not found")
        return thread.GetFrameAtIndex(frame_index).GetPC()

    def handle_disassemble(self, params: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Disassemble `count` instructions starting at a frame PC or address"""
        target = self.state.ensure_target()
        count = int(params.get("count", 10) or 10)
        if count <= 0:
            raise LLDBError("INVALID_INPUT", "Instruction count must be positive")

        start = self._resolve_start(params)
        address = target.ResolveLoadAddress(start)
        if address is None or not address.IsValid():
            address = lldb.SBAddress(start, target)

        instructions = target.ReadInstructions(address, count)
        result: List[Dict[str, Any]] = []
        for index in range(instructions.GetSize()):
            instruction = instructions.GetInstructionAtIndex(index)
            instruction_address = instruction.GetAddress()
            load_address = instruction_address.GetLoadAddress(target)
            if load_address == lldb.LLDB_INVALID_ADDRESS:
                load_address = start + index

            line_entry = instruction_address.GetLineEntry()
            if line_entry is not None and line_entry.IsValid():
                file_spec = line_entry.GetFileSpec()
                file_path = file_spec.fullpath if file_spec is not None and file_spec.IsValid() else None
                line_number = line_entry.GetLine()
            else:
                file_path = None
                line_number = 0

            symbol = instruction_address.GetSymbol()
            result.append({
                "address": load_address,
                "mnemonic": instruction.GetMnemonic(target),
                "operands": instruction.GetOperands(target),
                "comment": instruction.GetComment(target) or None,
                "symbol": symbol.GetName() if symbol is not None and symbol.IsValid() else None,
                "file": file_path,
                "line": line_number,
            })

        return result
