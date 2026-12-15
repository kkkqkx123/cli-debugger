"""
Execution Handler
Handles execution control (suspend, resume, step operations)
"""

import lldb
import sys
import os
from typing import Any, Dict

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from utils.errors import LLDBError


class ExecutionHandler:
    """Handler for execution control operations"""

    def __init__(self, state):
        self.state = state

    def handle_suspend(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Suspend execution (process or thread level)"""
        thread_id = params.get("threadId")

        if thread_id:
            # Thread-level suspend
            thread = self.state.get_thread_by_id(thread_id)
            thread.Suspend()
            return {"success": True, "level": "thread", "threadId": thread_id}
        else:
            # Process-level stop
            process = self.state.ensure_process()
            process.Stop()
            return {"success": True, "level": "process", "state": self.state.get_process_state()}

    def handle_resume(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Resume execution (process or thread level)"""
        thread_id = params.get("threadId")

        if thread_id:
            # Thread-level resume
            thread = self.state.get_thread_by_id(thread_id)
            thread.Resume()
            return {"success": True, "level": "thread", "threadId": thread_id}
        else:
            # Process-level continue
            process = self.state.ensure_process()
            process.Continue()
            return {"success": True, "level": "process"}

    def handle_step_into(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Step into"""
        thread_id = params.get("threadId")
        thread = self.state.get_thread_by_id(thread_id)
        thread.StepInto()
        return {"success": True}

    def handle_step_over(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Step over"""
        thread_id = params.get("threadId")
        thread = self.state.get_thread_by_id(thread_id)
        thread.StepOver()
        return {"success": True}

    def handle_step_out(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Step out"""
        thread_id = params.get("threadId")
        thread = self.state.get_thread_by_id(thread_id)
        thread.StepOut()
        return {"success": True}

    def handle_step_instruction(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Step one or more machine instructions.

        The bridge runs the debugger asynchronously so Continue/waitForEvent
        can stream stop events. Instruction stepping however must expose the
        resulting frame immediately, so it is executed synchronously (toggle
        async off for the call) and restored afterwards.
        """
        thread_id = params.get("threadId")
        count = int(params.get("count", 1) or 1)
        step_over = bool(params.get("over", False))

        if count <= 0:
            raise LLDBError("INVALID_INPUT", "Instruction step count must be positive")

        process = self.state.ensure_process()
        thread = self.state.get_thread_by_id(thread_id)

        debugger = self.state.debugger
        previous_async = debugger.GetAsync() if debugger is not None else True
        if debugger is not None:
            debugger.SetAsync(False)
        try:
            for _ in range(count):
                error = thread.StepInstruction(step_over)
                if error is not None and error.Fail():
                    detail = error.GetCString() or "Instruction step failed"
                    raise LLDBError("STEP_FAILED", detail)
                if process.GetState() != lldb.eStateStopped:
                    break
        finally:
            if debugger is not None:
                debugger.SetAsync(previous_async)

        return {"success": True, "count": count, "over": step_over}
