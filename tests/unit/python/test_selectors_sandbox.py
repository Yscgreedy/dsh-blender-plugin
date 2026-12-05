# -*- coding: utf-8 -*-
"""Pure-logic unit tests for runtime/py/geometry/selectors.py and sandbox.py (Issue #52)."""

from __future__ import annotations

import math
import pytest

from runtime.py.geometry import sandbox, selectors


def _unit_box_records() -> tuple[list[selectors.FaceRecord], list[selectors.EdgeRecord]]:
    """A 1x1x1 box centered at origin with 6 faces and representative edges."""
    faces = [
        selectors.FaceRecord(0, (0.0, 0.0, 1.0), (0.0, 0.0, 0.5), area=1.0, tag="lid", op_id="op1"),
        selectors.FaceRecord(1, (0.0, 0.0, -1.0), (0.0, 0.0, -0.5), area=1.0, tag="base", op_id="op1"),
        selectors.FaceRecord(2, (0.0, -1.0, 0.0), (0.0, -0.5, 0.0), area=1.0, tag="wall", op_id="op2"),
        selectors.FaceRecord(3, (0.0, 1.0, 0.0), (0.0, 0.5, 0.0), area=1.0, tag="wall", op_id="op2"),
        selectors.FaceRecord(4, (-1.0, 0.0, 0.0), (-0.5, 0.0, 0.0), area=1.0, tag="wall", op_id="op2"),
        selectors.FaceRecord(5, (1.0, 0.0, 0.0), (0.5, 0.0, 0.0), area=1.0, tag="wall", op_id="op2"),
    ]
    edges = [
        # 4 sharp vertical corners (90 deg dihedral)
        selectors.EdgeRecord(0, (-0.5, -0.5, -0.5), (-0.5, -0.5, 0.5), (2, 4), dihedral_deg=90.0),
        selectors.EdgeRecord(1, (0.5, -0.5, -0.5), (0.5, -0.5, 0.5), (2, 5), dihedral_deg=90.0),
        # 1 smooth vertical subdivision seam (5 deg dihedral -> must be skipped by vertical)
        selectors.EdgeRecord(2, (0.0, -0.5, -0.5), (0.0, -0.5, 0.5), (2, 2), dihedral_deg=5.0),
        # Top rim horizontal edge between top (0) and front (2)
        selectors.EdgeRecord(3, (-0.5, -0.5, 0.5), (0.5, -0.5, 0.5), (0, 2), dihedral_deg=90.0),
        # Bottom rim horizontal edge between bottom (1) and front (2)
        selectors.EdgeRecord(4, (-0.5, -0.5, -0.5), (0.5, -0.5, -0.5), (1, 2), dihedral_deg=90.0),
        # Boundary edge on top
        selectors.EdgeRecord(5, (-0.5, 0.5, 0.5), (0.5, 0.5, 0.5), (0,), dihedral_deg=None, is_boundary=True),
    ]
    return faces, edges


class TestFaceSelectors:
    def test_directional_extremes_and_axis_comparisons(self) -> None:
        faces, _ = _unit_box_records()
        assert selectors.select_faces(faces, "top").indices == (0,)
        assert selectors.select_faces(faces, "bottom").indices == (1,)
        assert selectors.select_faces(faces, "front").indices == (2,)
        assert selectors.select_faces(faces, "back").indices == (3,)
        assert selectors.select_faces(faces, "left").indices == (4,)
        assert selectors.select_faces(faces, "right").indices == (5,)
        assert selectors.select_faces(faces, "sides").indices == (2, 3, 4, 5)
        assert selectors.select_faces(faces, "max_z").indices == (0,)
        assert selectors.select_faces(faces, "min_z").indices == (1,)
        assert selectors.select_faces(faces, "x > 0.2").indices == (5,)
        assert selectors.select_faces(faces, "z < 0").indices == (1,)

    def test_lineage_tags_ops_and_boolean_combinators(self) -> None:
        faces, _ = _unit_box_records()
        assert selectors.select_faces(faces, "tag:lid").indices == (0,)
        assert selectors.select_faces(faces, "op:op1").indices == (0, 1)
        assert selectors.select_faces(faces, selectors.And("sides", "x >= 0")).indices == (2, 3, 5)
        assert selectors.select_faces(faces, selectors.Or("top", "bottom")).indices == (0, 1)
        assert selectors.select_faces(faces, selectors.Not("sides")).indices == (0, 1)
        assert selectors.select_faces(faces, {"and": ["tag:wall", "y < 0"]}).indices == (2,)

    def test_zero_hit_emits_warning_or_raises_when_strict(self) -> None:
        faces, _ = _unit_box_records()
        res = selectors.select_faces(faces, "z > 10.0")
        assert res.empty is True
        assert res.indices == ()
        assert res.warning is not None and "0 faces" in res.warning
        with pytest.raises(selectors.EmptySelectionError):
            selectors.select_faces(faces, "z > 10.0", strict_nonempty=True)


class TestEdgeSelectors:
    def test_vertical_skips_smooth_seams_and_rim_selectors_work(self) -> None:
        faces, edges = _unit_box_records()
        # Edge 2 is vertical but only 5 deg dihedral -> filtered out
        assert selectors.select_edges(edges, faces, "vertical").indices == (0, 1)
        assert selectors.select_edges(edges, faces, "horizontal").indices == (3, 4, 5)
        assert selectors.select_edges(edges, faces, "top_rim").indices == (3, 5)
        assert selectors.select_edges(edges, faces, "bottom_rim").indices == (4,)
        assert selectors.select_edges(edges, faces, "boundary").indices == (5,)
        assert selectors.select_edges(edges, faces, "sharp:45").indices == (0, 1, 3, 4, 5)
        assert selectors.select_edges(edges, faces, selectors.Between("top", "front")).indices == (3,)
        assert selectors.select_edges(edges, faces, selectors.OnFaces("bottom")).indices == (4,)

    def test_edge_zero_hit_never_silently_skips(self) -> None:
        faces, edges = _unit_box_records()
        res = selectors.select_edges(edges, faces, "z > 99")
        assert res.empty is True
        assert res.warning is not None and "0 edges" in res.warning
        with pytest.raises(selectors.EmptySelectionError):
            selectors.select_edges(edges, faces, "z > 99", strict_nonempty=True)


class TestSandboxValidationAndNaming:
    def test_hard_blocks_only_nan_inf_and_empty_mesh_and_warns_otherwise(self) -> None:
        assert sandbox.vertices_have_nan_or_inf([(0.0, 0.0, 0.0), (math.nan, 0.0, 0.0)]) is True
        nan_out = sandbox.validate_mesh_metrics(sandbox.MeshMetrics(verts=8, faces=6, has_nan_or_inf=True))
        assert nan_out.ok is False and nan_out.verdict == "fail" and nan_out.rolled_back is True
        assert nan_out.error_code == "nan_or_inf_vertex"

        empty_out = sandbox.validate_mesh_metrics(sandbox.MeshMetrics(verts=0, faces=0))
        assert empty_out.ok is False and empty_out.verdict == "fail" and empty_out.error_code == "empty_mesh"

        warn_out = sandbox.validate_mesh_metrics(
            sandbox.MeshMetrics(verts=8, faces=5, watertight=False, boundary_edges=4, nonmanifold_edges=1)
        )
        assert warn_out.ok is True
        assert warn_out.verdict == "degraded"
        assert warn_out.rolled_back is False
        assert any("open_boundary" in w for w in warn_out.warnings)
        assert any("nonmanifold" in w for w in warn_out.warnings)

    def test_zero_001_planning_cross_collection_collision_and_batch_cleanup(self) -> None:
        existing = {
            "Chassis": "Main",
            "Wheel_0": "Main",
            "Wheel_1": "Main",
            "Wheel_2": "Main",
            "OtherPart": "OtherCol",
        }
        plan = sandbox.plan_commit_targets(
            ["Chassis", "Wheel_0", "Wheel_1", "Bumper"],
            existing,
            target_collection="Main",
            batch_prefixes={"Wheel": 2},
        )
        actions = {item.name: item.action for item in plan.items}
        assert actions == {
            "Chassis": "replace_in_place",
            "Wheel_0": "replace_in_place",
            "Wheel_1": "replace_in_place",
            "Bumper": "create",
        }
        assert plan.stale_to_remove == ("Wheel_2",)

        with pytest.raises(sandbox.NameCollisionError) as exc_info:
            sandbox.plan_commit_targets(["OtherPart"], existing, target_collection="Main")
        assert exc_info.value.code == "name_collision"
        assert exc_info.value.detail["existing_collection"] == "OtherCol"


class TestSandboxSolversGuardsAndDiff:
    def test_boolean_solver_priority_and_no_fast_fallback(self) -> None:
        assert sandbox.select_boolean_solver(("MANIFOLD", "EXACT")) == "MANIFOLD"
        assert sandbox.select_boolean_solver(("EXACT",)) == "EXACT"
        with pytest.raises(sandbox.SandboxError) as exc_info:
            sandbox.select_boolean_solver(("FAST",))
        assert exc_info.value.code == "missing_boolean_solver"
        with pytest.raises(sandbox.SandboxError) as exc_fast:
            sandbox.select_boolean_solver(("MANIFOLD",), preferred="FAST")
        assert exc_fast.value.code == "forbidden_solver"

        sandbox.register_boolean_backend("manifold3d", lambda a, b, op: (a, b, op))
        try:
            assert sandbox.select_boolean_solver(("MANIFOLD", "EXACT")) == "manifold3d"
        finally:
            sandbox.unregister_boolean_backend("manifold3d")

    def test_l1_to_l4_change_guards(self) -> None:
        # L4: human_locked / edit_mode / human_modified
        d_lock = sandbox.evaluate_change_guard(
            sandbox.GuardContext(target_objects=("Cube",), human_locked=frozenset({"Cube"}))
        )
        assert not d_lock.allowed and d_lock.code == "human_locked"

        d_edit = sandbox.evaluate_change_guard(
            sandbox.GuardContext(target_objects=("Cube",), edit_mode_objects=frozenset({"Cube"}))
        )
        assert not d_edit.allowed and d_edit.code == "human_edit_mode"

        # L3: destructive requires confirmation or dry_run
        d_l3 = sandbox.evaluate_change_guard(sandbox.GuardContext(level="L3", destructive=True))
        assert not d_l3.allowed and d_l3.code == "destructive_confirmation_required"
        d_l3_dry = sandbox.evaluate_change_guard(
            sandbox.GuardContext(level="L3", destructive=True, dry_run=True)
        )
        assert d_l3_dry.allowed and d_l3_dry.dry_run_only

        # L2: requires checkpoint if missing
        d_l2 = sandbox.evaluate_change_guard(sandbox.GuardContext(level="L2", has_checkpoint=False))
        assert d_l2.allowed and d_l2.requires_checkpoint

    def test_compact_spatial_diff_format(self) -> None:
        before = sandbox.MeshMetrics(verts=8, faces=6, volume=1.0, bbox=((0, 0, 0), (1, 1, 1)))
        after = sandbox.MeshMetrics(verts=16, faces=14, volume=1.25, bbox=((0, 0, 0), (1, 1, 1.5)))
        diff = sandbox.format_compact_diff("Bracket", after, before)
        assert diff["ok"] is True
        assert diff["verdict"] == "pass"
        assert "V=16(+8)" in diff["summary"]
        assert "F=14(+8)" in diff["summary"]
        assert "WT=Y" in diff["summary"]
        assert "NM=0" in diff["summary"]
        assert "[1x1x1.5]" in diff["summary"]

    def test_push_gui_undo_skips_headless_and_runs_gui(self) -> None:
        calls: list[str] = []

        class _App:
            background = True

        class _Ed:
            def undo_push(self, message: str = "") -> None:
                calls.append(message)

        class _Ops:
            ed = _Ed()

        class _Bpy:
            app = _App()
            ops = _Ops()

        fake = _Bpy()
        assert sandbox.push_gui_undo(fake, "DSH: headless") is False
        assert calls == []

        fake.app.background = False
        assert sandbox.push_gui_undo(fake, "DSH: gui") is True
        assert calls == ["DSH: gui"]
