"""Real evaluation of the bounded internal linear-array template."""
from unittest.mock import patch

import bpy

from runtime.py.geometry.gn_impl import linear_array


def _cube():
    bpy.ops.mesh.primitive_cube_add(size=2)
    return bpy.context.object


def _coords(mesh):
    return sorted(tuple(round(float(axis), 5) for axis in vertex.co) for vertex in mesh.vertices)


def _component_sizes(mesh):
    adjacent = [set() for _ in mesh.vertices]
    for edge in mesh.edges:
        a, b = edge.vertices
        adjacent[a].add(b)
        adjacent[b].add(a)
    unseen = set(range(len(adjacent)))
    sizes = []
    while unseen:
        pending = [unseen.pop()]
        size = 0
        while pending:
            vertex = pending.pop()
            size += 1
            neighbors = adjacent[vertex] & unseen
            unseen -= neighbors
            pending.extend(neighbors)
        sizes.append(size)
    return sorted(sizes)


def _check_array(ctx, count, offset):
    obj = _cube()
    source = _coords(obj.data)
    unrelated = bpy.data.node_groups.new("User Tree", "GeometryNodeTree")
    unrelated.nodes.new("GeometryNodeMeshCube")
    groups = set(bpy.data.node_groups.keys())
    tree = linear_array.build_linear_array(count, offset)
    ctx.require("builder only creates one unattached group",
                set(bpy.data.node_groups.keys()) == groups | {tree.name}
                and not obj.modifiers and len(unrelated.nodes) == 1, groups)
    ctx.require("five nodes and six links are semantically valid",
                len(tree.nodes) == 5 and len(tree.links) == 6 and all(link.is_valid for link in tree.links))
    mod = obj.modifiers.new("Fixture Array", "NODES")
    mod.node_group = tree
    bpy.context.view_layer.update()
    baked = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    mesh = baked.to_mesh()
    try:
        expected = sorted(tuple(round(coord[i] + n * offset[i], 5) for i in range(3))
                          for n in range(count) for coord in source)
        ctx.check("exact translated cube vertices", _coords(mesh) == expected, _coords(mesh))
        ctx.check("realized topology count", len(mesh.vertices) == 8 * count and len(mesh.polygons) == 6 * count,
                  (len(mesh.vertices), len(mesh.polygons)))
        ctx.check("realized array contains separate closed cube shells", _component_sizes(mesh) == [8] * count,
                  _component_sizes(mesh))
    finally:
        baked.to_mesh_clear()
    evaluated_data = bpy.data.meshes.new_from_object(baked)
    witness = bpy.data.objects.new("Evaluated Array Witness", evaluated_data)
    bpy.context.scene.collection.objects.link(witness)
    audit = ctx.api("audit")("mesh", {"objects": [witness.name], "self_intersect": True})
    ctx.check("actual evaluated mesh audit passes", audit.get("state") == "pass" and audit.get("clean") is True
              and audit["objects"][0]["verts"] == 8 * count and audit["objects"][0]["polys"] == 6 * count, audit)
    ctx.check("source cube and user tree unchanged",
              _coords(obj.data) == source and len(obj.data.polygons) == 6 and len(unrelated.nodes) == 1)


def test_negative_non_axis_array(ctx):
    _check_array(ctx, 4, [-3.25, 4.5, -1.5])


def test_single_item_zero_offset(ctx):
    _check_array(ctx, 1, [0, 0, 0])


def test_invalid_and_build_failure_do_not_leave_a_group(ctx):
    obj = _cube()
    source = _coords(obj.data)
    user_tree = bpy.data.node_groups.new("User Tree", "GeometryNodeTree")
    user_tree.nodes.new("GeometryNodeMeshCube")
    before = set(bpy.data.node_groups.keys())
    failures = []
    for params in ((0, [1, 0, 0]), (3, [0, 0, 0]), (3, [float("nan"), 0, 0])):
        try:
            linear_array.build_linear_array(*params)
        except ValueError:
            failures.append(True)
    ctx.check("invalid parameters create no node group", len(failures) == 3 and set(bpy.data.node_groups.keys()) == before)
    with patch.object(linear_array, "_connect", side_effect=ValueError("fixture socket failure")):
        try:
            linear_array.build_linear_array(3, [4, 0, 0])
        except ValueError as exc:
            ctx.check("temporary build failure is propagated", str(exc) == "fixture socket failure")
        else:
            ctx.check("temporary build must not silently succeed", False)
    ctx.check("failed build removes only its new tree",
              set(bpy.data.node_groups.keys()) == before and len(user_tree.nodes) == 1
              and not obj.modifiers and _coords(obj.data) == source)



def test_native_modifier_inputs_update_existing_tree(ctx):
    obj = _cube()
    source = _coords(obj.data)
    tree = linear_array.build_linear_array(1, [0, 0, 0])
    mod = obj.modifiers.new("Repeat parameters", "NODES")
    mod.node_group = tree
    inputs = {s.name: s.identifier for s in tree.interface.items_tree
              if s.item_type == "SOCKET" and s.in_out == "INPUT"}
    other = _cube()
    other_mod = other.modifiers.new("Original parameters", "NODES")
    other_mod.node_group = tree

    # Blender 5.2 replaced GN modifier IDProperties with public RNA inputs.
    # https://developer.blender.org/docs/release_notes/5.2/python_api/
    if tuple(bpy.app.version) >= (5, 2, 0):
        count = getattr(mod.properties.inputs, inputs["Count"])
        offset = getattr(mod.properties.inputs, inputs["Offset"])
        count.value = 2
        offset.value = (3.0, 0.5, -2.0)
        readback = (count.value, tuple(offset.value))
    else:
        mod[inputs["Count"]] = 2
        mod[inputs["Offset"]] = (3.0, 0.5, -2.0)
        readback = (mod[inputs["Count"]], tuple(mod[inputs["Offset"]]))
    ctx.check("native modifier inputs read back the assigned values",
              readback == (2, (3.0, 0.5, -2.0)), readback)
    obj.update_tag()
    bpy.context.view_layer.update()
    baked = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    mesh = baked.to_mesh()
    try:
        expected = sorted(source + [(x + 3, y + 0.5, z - 2) for x, y, z in source])
        ctx.check("native input update re-evaluates without replacing node tree",
                  mod.node_group == tree and _coords(mesh) == expected, _coords(mesh))
    finally:
        baked.to_mesh_clear()
    unchanged = other.evaluated_get(bpy.context.evaluated_depsgraph_get())
    mesh = unchanged.to_mesh()
    try:
        ctx.check("another modifier sharing the group retains its original one-copy output",
                  other_mod.node_group == tree and _coords(mesh) == source and len(mesh.polygons) == 6,
                  _coords(mesh))
    finally:
        unchanged.to_mesh_clear()
    ctx.check("native parameter edits leave source meshes and group defaults intact",
              _coords(obj.data) == source and _coords(other.data) == source
              and tree.interface.items_tree["Count"].default_value == 1
              and tuple(tree.interface.items_tree["Offset"].default_value) == (0.0, 0.0, 0.0))
