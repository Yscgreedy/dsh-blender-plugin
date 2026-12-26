"""Stored deform weights: coverage and optional four-influence handoff profile."""
import bpy


def test_weight_profiles(ctx):
    bpy.ops.object.armature_add(enter_editmode=True)
    arm = bpy.context.object
    arm.data.edit_bones[0].name = "A"
    for name in ("B", "C", "D", "E", "Helper"):
        bone = arm.data.edit_bones.new(name)
        bone.tail = (0, 0, 1)
    bpy.ops.object.mode_set(mode="OBJECT")
    arm.data.bones["Helper"].use_deform = False
    bpy.ops.mesh.primitive_plane_add()
    mesh = bpy.context.object
    mesh.modifiers.new("Skin", "ARMATURE").object = arm
    for bone in arm.data.bones:
        mesh.vertex_groups.new(name=bone.name)
    groups = mesh.vertex_groups
    groups["A"].add([0, 1, 2, 3], 1.0, "REPLACE")
    groups["Helper"].add([0, 1, 2, 3], 1.0, "REPLACE")

    def report(**opts):
        out = ctx.call(ctx.api("anim"), "rig_report", armature=arm.name, **opts)
        return {item["id"]: item for item in out["items"]}

    assert report(weight_profile="normalized4")["weight_quality"]["status"] == "pass"
    groups["A"].add([0], 0.5, "REPLACE")
    for name in "ABCDE":
        groups[name].add([1], 0.2, "REPLACE")
    assert "weight_quality" not in report()
    assert report()["weights"]["status"] == "pass"
    strict = report(weight_profile="normalized4")["weight_quality"]
    assert (strict["status"], strict["outside_sum"], strict["over_limit"]) == ("fail", 1, 1)
    assert [(s["mesh"], s["vertex"]) for s in strict["sample"]] == [(mesh.name, 0), (mesh.name, 1)]
    for bone in arm.data.bones:
        bone.use_deform = False
    weights = report()["weights"]
    ctx.require("helper groups never count as skin weights", weights["status"] == "fail", weights)
