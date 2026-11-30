"""Failure receipts for the add-on: one availability envelope plus the 2.x fields.

Every failure answers stage / root_cause / fix / fallback / evidence (schema from
config/availability.json via availability.py) while keeping status / message / error /
code / fix readable by older clients. The caller picks the stage: a paused session, a
disabled online-access switch, a broken handler and an unknown command are different
failures and must not share one. Success receipts never grow this envelope.

Split out of server.py to keep that module inside the 600-line file budget.
"""

from __future__ import annotations

import os
import traceback

from .availability import availability_failure


def command_label(value):
    """Command name for evidence; a missing type becomes an empty label."""
    return "" if value is None else str(value)


def failure_site(exc):
    """Deepest traceback frame as one short line (keeps evidence inside budget)."""
    frames = traceback.extract_tb(exc.__traceback__)
    if not frames:
        return ""
    last = frames[-1]
    return "%s:%s in %s" % (os.path.basename(last.filename), last.lineno, last.name)


def raised_at_call_boundary(exc):
    """True for a binding error of the handler(**params) call, not one raised inside it."""
    return len(traceback.extract_tb(exc.__traceback__)) <= 1


def failure_receipt(stage, root_cause, fix, fallback, evidence=None, code="", **legacy):
    """One failure receipt: the availability envelope plus the legacy fields.

    Stage is one of the config/availability.json enum and picking it is the
    caller's job: a paused session, a disabled online-access switch, a broken
    handler and an unknown command are different failures and must not share
    one stage. ok is False only here; success receipts never grow the envelope.
    """
    receipt = availability_failure(stage, root_cause, fix, fallback, evidence or {}, code)
    receipt["status"] = "error"
    message = legacy.pop("message", "")
    receipt["message"] = str(message) if message else receipt["root_cause"]
    for key, value in legacy.items():
        if value is not None:
            receipt[key] = value
    return receipt


def invalid_params_failure(cmd_type, params, exc):
    """The handler signature rejected the params (nothing was executed)."""
    label = command_label(cmd_type)
    return failure_receipt(
        "addon",
        root_cause="params did not bind to %s handler: %s" % (label, exc),
        fix="Resend with the params listed for this command by blender_inspect(action=\"help\"); misspelled or extra keys are rejected.",
        fallback={"kind": "unavailable",
                  "summary": "the command did not run and the scene was left untouched"},
        evidence={
            "command": label,
            "exception": type(exc).__name__,
            "params": sorted(str(key) for key in params) if isinstance(params, dict) else None,
            "at": failure_site(exc),
        },
        code="invalid_params",
        message=str(exc),
    )


def handler_failure(cmd_type, exc):
    """A command handler raised: report it at the bpy-facing stage, not as a bad request."""
    label = command_label(cmd_type)
    return failure_receipt(
        "bpy",
        root_cause="%s raised %s: %s" % (label, type(exc).__name__, exc),
        fix="Read the full traceback in Blender system console, then fix the params or the "
            "scene state at evidence.at and retry.",
        fallback={"kind": "unavailable",
                  "summary": "the command produced no result; the scene ran up to the "
                             "failure point, so re-read the state before the next attempt"},
        evidence={"command": label, "exception": type(exc).__name__, "at": failure_site(exc)},
        code="bpy_error",
        message=str(exc),
    )


def dispatch_failure(command, exc):
    """The dispatch boundary itself raised (outside every handler)."""
    cmd_type = command.get("type") if isinstance(command, dict) else None
    return failure_receipt(
        "addon",
        root_cause="dispatch boundary raised %s: %s" % (type(exc).__name__, exc),
        fix="Read the traceback in Blender system console; this is an add-on boundary "
            "failure, not a bpy error. Reconnect the add-on and retry.",
        fallback={"kind": "unavailable",
                  "summary": "the command produced no receipt; the add-on connection may be stale"},
        evidence={"command": command_label(cmd_type), "exception": type(exc).__name__,
                  "at": failure_site(exc)},
        code="addondispatch_failure",
        message=str(exc),
    )


def queue_dispatch_failure(request_id, exc):
    """The main-thread queue could not turn one request into a receipt."""
    return failure_receipt(
        "queue",
        root_cause="main-thread command queue raised %s: %s" % (type(exc).__name__, exc),
        fix="Read the traceback in Blender system console, then resend this request; "
            "the queue keeps serving later requests.",
        fallback={"kind": "unavailable",
                  "summary": "this request got no receipt; the queue itself is still running"},
        evidence={"requestId": None if request_id is None else str(request_id),
                  "exception": type(exc).__name__, "at": failure_site(exc)},
        code="queue_dispatch_failure",
        message=str(exc),
    )
