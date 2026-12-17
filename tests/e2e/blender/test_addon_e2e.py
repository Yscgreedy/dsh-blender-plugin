"""Real-Blender 4.2 add-on E2E (T10, release machine only).

One Blender process installs the committed extension zip into the user_default
repository, enables it through the bl_ext namespace, exercises get_addon_info /
execute_code / selection POST / pause gate / unknown command, then disables and
removes the extension. The raw log is kept in the fixture so the evidence pack can
save it unedited.

Run: DSH_BLENDER_EXE=/path/to/blender pytest tests/e2e/blender -m blender -v
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

# The availability contract is generated from config/availability.json, so the
# E2E check validates against that single source instead of a copied field list.
AVAILABILITY_CONTRACT = json.loads(
    (Path(__file__).resolve().parents[3] / "config" / "availability.json").read_text(encoding="utf-8")
)

import harness  # noqa: E402

pytestmark = pytest.mark.blender


@pytest.fixture(scope="session")
def blender_run():
    executable = harness.require_blender()
    with tempfile.TemporaryDirectory(prefix="t10-blender-e2e-") as tmp:
        run = harness.run_runner(Path(tmp), executable)
        yield run


def _dump(run):
    return json.dumps({
        "returncode": run["returncode"],
        "command": run["command"],
        "report": run["report"],
        "stderr_tail": (run["stderr"] or "")[-4000:],
        "stdout_tail": (run["stdout"] or "")[-4000:],
    }, ensure_ascii=False, indent=2)


def test_blender_process_exits_zero_and_reports_env(blender_run):
    assert blender_run["returncode"] == 0, _dump(blender_run)
    assert "T10_E2E_RESULT " in (blender_run["stdout"] or ""), _dump(blender_run)
    report = blender_run["report"]
    assert report is not None and report["blender"].startswith(("4.2.", "5.")), _dump(blender_run)
    failed = sorted(name for name, value in report["checks"].items() if not value["ok"])
    assert failed == [], _dump(blender_run)
    assert set(report["checks"]) == {
        "install_extension", "enable_addon", "get_addon_info", "execute_bpy_command",
        "selection_send", "collections_query", "pause_gate", "unknown_command", "uninstall",
    }


def test_extension_installs_and_enables_the_package(blender_run):
    detail = harness.check(blender_run, "install_extension")["detail"]
    assert detail["installed"] is True
    assert detail["operator_result"] == ["FINISHED"]
    package_dir = Path(detail["package_dir"])
    assert package_dir.name == "dsh_blender_bridge"
    assert package_dir.parent.name == "user_default"
    assert detail["extension_dir"].replace("\\", "/").endswith("user_extensions/user_default")

    enabled = harness.check(blender_run, "enable_addon")["detail"]
    assert enabled["module"] == "bl_ext.user_default.dsh_blender_bridge"
    assert enabled["addon_version"] == [3, 0, 0]
    assert enabled["protocol"] == 12
    assert enabled["commands"] == 23
    # The inbound listener port property is gone: the add-on dials the Gateway.
    assert enabled["scene_prop"] is False
    assert enabled["enabled_pair"] == [True, True], enabled
    assert enabled["module_file"].replace("\\", "/").endswith("dsh_blender_bridge/__init__.py")


def test_get_addon_info_contract(blender_run):
    response = harness.check(blender_run, "get_addon_info")["detail"]
    assert set(response) == {"status", "result"}
    assert response["status"] == "success"
    info = response["result"]
    assert info["name"] == "DSH Blender Bridge"
    assert info["addon_version"] == [3, 0, 0]
    assert info["protocol_version"] == 12
    # 23 registered commands: the handshake capabilities derive from
    # command_registry.COMMAND_NAMES (D6) rather than a hardcoded 16-name list.
    assert len(info["capabilities"]) == 23
    assert info["blender_version"].startswith(("4.2.", "5."))


def test_execute_code_runs_a_real_bpy_command(blender_run):
    detail = harness.check(blender_run, "execute_bpy_command")["detail"]
    assert detail["response"]["status"] == "success"
    assert detail["response"]["result"]["executed"] is True
    assert "T10_EXECUTED" in detail["response"]["result"]["result"]
    assert "Cube" in detail["objects"]
    assert "MESH" in detail["cube_types"]


def test_selection_query_in_live_blender(blender_run):
    detail = harness.check(blender_run, "selection_send")["detail"]
    query = detail["selection_query"]
    assert query["status"] == "success"
    assert query["result"]["count"] >= 1
    assert "Cube" in query["result"]["names"]
    cube = next(obj for obj in query["result"]["objects"] if obj["name"] == "Cube")
    assert cube["dimensions_mm"] == [2000.0, 2000.0, 2000.0]

    query_millimeters = detail["selection_query_millimeters"]
    assert query_millimeters["status"] == "success"
    cube_mm = next(obj for obj in query_millimeters["result"]["objects"] if obj["name"] == "Cube")
    assert cube_mm["dimensions_mm"] == [2.0, 2.0, 2.0]


def test_collections_query_uses_live_scene_hierarchy(blender_run):
    detail = harness.check(blender_run, "collections_query")["detail"]
    for result in detail.values():
        assert result["status"] == "success", result
    active = detail["active"]["result"]
    assert active == {
        "count": 5, "returned": 5, "scene": {"name": "Collections Working", "file": None},
        "collections": [
            {"name": "Assembly", "count": 2, "selected_count": 1, "parent": None},
            {"name": "Nested", "count": 1, "selected_count": 1, "parent": "Assembly"},
            {"name": "Branch", "count": 0, "selected_count": 0, "parent": None},
            {"name": "Root And Nested", "count": 0, "selected_count": 0, "parent": None},
            {"name": "Shared", "count": 0, "selected_count": 0, "parent": None},
        ],
    }
    assert detail["limited"]["result"] == {
        **active, "returned": 2, "collections": active["collections"][:2],
    }
    other = detail["other"]["result"]
    assert other["count"] == other["returned"] == 3
    assert other["scene"]["name"] == "Collections Other"
    assert [(row["name"], row["parent"]) for row in other["collections"]] == [
        ("Nested", "Other Only"), ("Other Only", None), ("Shared", "Other Only"),
    ]


def test_pause_gate_and_unknown_command(blender_run):
    paused = harness.check(blender_run, "pause_gate")["detail"]
    assert paused["blocked"]["status"] == "error"
    assert paused["blocked"]["error"] == "AI_PAUSED"
    assert "继续 AI 操作" in paused["blocked"]["message"]
    assert paused["allowed"]["status"] == "success"
    assert paused["allowed"]["result"]["name"] == "Scene"

    unknown = harness.check(blender_run, "unknown_command")["detail"]
    assert unknown["status"] == "error"
    assert unknown["message"] == "Unknown command type: definitely_not_a_command"
    assert unknown["ok"] is False
    assert unknown["stage"] == "addon"
    assert unknown["code"] == "unknown_command"
    assert set(unknown) == {
        "status", "message", "ok", "code", "stage",
        "root_cause", "fix", "fallback", "evidence",
    }
    assert set(AVAILABILITY_CONTRACT["requiredFields"]) <= set(unknown)
    assert unknown["stage"] in AVAILABILITY_CONTRACT["stages"]
    assert unknown["fallback"]["kind"] in AVAILABILITY_CONTRACT["fallbackKinds"]
    assert unknown["root_cause"].strip() and unknown["fix"].strip()
    assert unknown["evidence"]["command"] == "definitely_not_a_command"


def test_uninstall_leaves_no_scene_props_timers_or_files(blender_run):
    detail = harness.check(blender_run, "uninstall")["detail"]
    assert detail["residue"] == {
        "port_prop": False, "pause_prop": False, "selection_prop": False,
    }
    assert detail["timer_registered"] is False
    assert detail["package_dir_removed"] is True
    assert detail["still_enabled"] == [False, False]
    if detail["uninstall_error"] is None:
        assert detail["operator_result"] == ["FINISHED"]
    else:
        # Documented background-mode limitation of Blender's UI operator, not an
        # add-on defect; the extension directory is still removed in the report.
        assert "tag_redraw" in detail["uninstall_error"] or "context" in detail["uninstall_error"]
