"""
LLDB State and Type Converters
"""

import lldb
from typing import Any, Dict


def _state_map() -> Dict[int, str]:
    """Process/thread state map tolerant of lldb versions without eStateResuming."""
    state_map = {
        lldb.eStateInvalid: "invalid",
        lldb.eStateUnloaded: "unloaded",
        lldb.eStateConnected: "connected",
        lldb.eStateAttaching: "attaching",
        lldb.eStateLaunching: "launching",
        lldb.eStateStopped: "stopped",
        lldb.eStateRunning: "running",
        lldb.eStateStepping: "stepping",
        lldb.eStateCrashed: "crashed",
        lldb.eStateDetached: "detached",
        lldb.eStateSuspended: "suspended",
    }
    # eStateResuming was removed from newer lldb releases; keep the mapping
    # only when the running toolchain still defines it.
    resuming = getattr(lldb, "eStateResuming", None)
    if resuming is not None:
        state_map[resuming] = "resuming"
    return state_map


def get_thread_state(thread: lldb.SBThread) -> str:
    """Convert LLDB thread state to string (SBThread exposes no GetState)."""
    if thread.GetStopReason() == lldb.eStopReasonNone:
        return "running"
    if thread.IsSuspended():
        return "suspended"
    return "stopped"


def get_stop_reason(thread: lldb.SBThread) -> str:
    """Convert LLDB stop reason to string"""
    reason_map = {
        lldb.eStopReasonInvalid: "invalid",
        lldb.eStopReasonNone: "none",
        lldb.eStopReasonTrace: "trace",
        lldb.eStopReasonBreakpoint: "breakpoint",
        lldb.eStopReasonWatchpoint: "watchpoint",
        lldb.eStopReasonSignal: "signal",
        lldb.eStopReasonException: "exception",
        lldb.eStopReasonExec: "exec",
        lldb.eStopReasonPlanComplete: "planComplete",
        lldb.eStopReasonThreadExiting: "threadExiting",
    }
    return reason_map.get(thread.GetStopReason(), "unknown")


def get_process_state(process: lldb.SBProcess) -> str:
    """Convert LLDB process state to string"""
    if not process:
        return "none"

    return _state_map().get(process.GetState(), "unknown")


def get_event_type(event: lldb.SBEvent) -> str:
    """Convert LLDB event type to string"""
    if lldb.SBProcess.GetRestartedFromEvent(event):
        return "restarted"
    process = lldb.SBProcess.GetProcessFromEvent(event)
    state = process.GetState()
    if state == lldb.eStateCrashed:
        return "crashed"
    if state == lldb.eStateExited:
        return "exited"
    if state == lldb.eStateStopped:
        # A bare "stopped" hides why the process stopped; report the
        # selected thread's stop reason so callers can tell breakpoints
        # apart from steps, signals and watchpoints.
        for index in range(process.GetNumThreads()):
            reason = process.GetThreadAtIndex(index).GetStopReason()
            if reason == lldb.eStopReasonBreakpoint:
                return "breakpoint"
            if reason == lldb.eStopReasonPlanComplete:
                return "step"
            if reason in (lldb.eStopReasonSignal, lldb.eStopReasonException):
                return "exception"
            if reason == lldb.eStopReasonWatchpoint:
                return "watchpoint"
        return "stopped"
    return "unknown"


def frame_to_dict(frame: lldb.SBFrame, index: int) -> Dict[str, Any]:
    """Convert LLDB frame to dictionary"""
    line_entry = frame.GetLineEntry()
    file_spec = line_entry.GetFileSpec()

    return {
        "id": index,
        "location": (
            f"{file_spec.GetFilename()}:{line_entry.line}" if file_spec else "<unknown>"
        ),
        "file": file_spec.fullpath if file_spec else None,
        "line": line_entry.line,
        "column": line_entry.column,
        "method": frame.GetFunctionName() or "<unknown>",
        "module": (
            frame.GetModule().GetFileSpec().GetFilename() if frame.GetModule() else None
        ),
        "address": frame.GetPC(),
        "isInlined": frame.IsInlined(),
    }


def _type_class_of(type_obj: lldb.SBType) -> int:
    """Type class of an SBType, tolerant of typedef chains."""
    try:
        canonical = type_obj.GetCanonicalType()
        if canonical.IsValid():
            return canonical.GetTypeClass()
    except Exception:
        pass
    return type_obj.GetTypeClass()


def _is_aggregate(type_obj: lldb.SBType) -> bool:
    """Whether the type is a struct/class/union (IsStructType was removed)."""
    return _type_class_of(type_obj) in (
        lldb.eTypeClassStruct,
        lldb.eTypeClassClass,
        lldb.eTypeClassUnion,
    )


def is_struct_type(type_obj: lldb.SBType) -> bool:
    """Struct check without the removed SBType.IsStructType."""
    return _type_class_of(type_obj) == lldb.eTypeClassStruct


def is_class_type(type_obj: lldb.SBType) -> bool:
    """Class check without the removed SBType.IsClassType."""
    return _type_class_of(type_obj) == lldb.eTypeClassClass


def is_union_type(type_obj: lldb.SBType) -> bool:
    """Union check without the removed SBType.IsUnionType."""
    return _type_class_of(type_obj) == lldb.eTypeClassUnion


def is_enum_type(type_obj: lldb.SBType) -> bool:
    """Enumeration check without the removed SBType.IsEnumerationType."""
    return _type_class_of(type_obj) == lldb.eTypeClassEnumeration


def variable_to_dict(var: lldb.SBValue, kind: str) -> Dict[str, Any]:
    """Convert LLDB variable to dictionary"""
    type_obj = var.GetType()

    # Try to get object description for complex types
    object_description = None
    try:
        desc = var.GetObjectDescription()
        if desc:
            object_description = desc
    except Exception:
        pass

    return {
        "name": var.GetName() or "<anonymous>",
        "type": type_obj.GetName() or "<unknown>",
        "value": get_value_string(var),
        "kind": kind,
        "isPointer": type_obj.IsPointerType(),
        "isArray": type_obj.IsArrayType(),
        "isStruct": _is_aggregate(type_obj),
        "numChildren": var.GetNumChildren(),
        "isNil": (
            var.GetValueAsUnsigned() == 0 if type_obj.IsPointerType() else False
        ),
        "objectDescription": object_description,
        "valueAsSigned": var.GetValueAsSigned(),
    }


def get_value_string(var: lldb.SBValue) -> str:
    """Get LLDB variable value as string"""
    # Try to get summary first (for containers, etc.)
    summary = var.GetSummary()
    if summary:
        return summary

    # Get value
    value = var.GetValue()
    if value:
        return value

    # For complex types, show type name
    return f"<{var.GetType().GetName()}>"
