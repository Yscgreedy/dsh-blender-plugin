"""Finite built-in linear instance array. No arbitrary graph or target mutation.

The builder creates an unattached Blender node group from its bundled graph;
the caller owns the returned group. A future dispatch layer can decide how
to attach it. Input limits apply to creation, not subsequent manual edits.
"""
import json
import math
from pathlib import Path
import struct

_MAX_COUNT = 128
_MAX_OFFSET = 1e6  # Blender units; leave margin inside float32 socket range.
_TEMPLATE = Path(__file__).with_name("linear_array.json")


def _offset3(offset):
    if not isinstance(offset, (tuple, list)) or len(offset) != 3:
        raise ValueError("offset must be three finite Blender-unit numbers")
    if any(type(x) not in (int, float) or abs(x) > _MAX_OFFSET or not math.isfinite(x) for x in offset):
        raise ValueError("offset must be finite and within ±1000000 Blender units")
    # Use exactly the values that Blender's float32 vector socket can represent.
    return list(struct.unpack("=3f", struct.pack("=3f", *offset)))


def linear_array_spec(count, offset):
    """Return an independent fixed graph specification with validated parameters."""
    if type(count) is not int or not 1 <= count <= _MAX_COUNT:
        raise ValueError("count must be an integer in [1, 128]")
    vector = _offset3(offset)
    if count > 1 and not any(vector):
        raise ValueError("multiple instances require a nonzero offset")
    graph = json.loads(_TEMPLATE.read_text(encoding="utf-8"))
    graph["parameters"] = {"count": count, "offset": vector}
    return graph


def _interface(tree, parameters):
    interface = tree.interface
    geometry_in = interface.new_socket(name="Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
    geometry_out = interface.new_socket(name="Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    count = interface.new_socket(name="Count", in_out="INPUT", socket_type="NodeSocketInt")
    count.min_value = 1
    count.max_value = _MAX_COUNT
    count.default_value = parameters["count"]
    offset = interface.new_socket(name="Offset", in_out="INPUT", socket_type="NodeSocketVector")
    offset.min_value = -_MAX_OFFSET
    offset.max_value = _MAX_OFFSET
    offset.default_value = parameters["offset"]
    return {"input": {"Geometry": geometry_in.identifier, "Count": count.identifier, "Offset": offset.identifier},
            "output": {"Geometry": geometry_out.identifier}}


def _typed_socket(sockets, identifier, kind):
    matches = [socket for socket in sockets if socket.identifier == identifier]
    if len(matches) != 1 or not matches[0].enabled or matches[0].type != kind:
        raise ValueError(f"Geometry Nodes socket {identifier!r} unavailable or not {kind}")
    return matches[0]


def _connect(tree, nodes, interfaces, link):
    source, output, target, input_name, kind = link
    output_id = interfaces.get(source, {}).get(output, output)
    input_id = interfaces.get(target, {}).get(input_name, input_name)
    source_socket = _typed_socket(nodes[source].outputs, output_id, kind)
    target_socket = _typed_socket(nodes[target].inputs, input_id, kind)
    result = tree.links.new(source_socket, target_socket)
    if not result.is_valid:
        raise ValueError(f"Geometry Nodes rejected {source}.{output} → {target}.{input_name}")


def _populate(tree, spec):
    interface_ids = _interface(tree, spec["parameters"])
    nodes = {key: tree.nodes.new(node_type) for key, node_type in spec["nodes"].items()}
    nodes["line"].mode = "OFFSET"
    _typed_socket(nodes["line"].inputs, "Start Location", "VECTOR").default_value = (0, 0, 0)
    _typed_socket(nodes["realize"].inputs, "Realize All", "BOOLEAN").default_value = True
    for link in spec["links"]:
        _connect(tree, nodes, interface_ids, link)


def build_linear_array(count, offset):
    """Return an unattached group; callers must check overlap for their source geometry."""
    spec = linear_array_spec(count, offset)
    import bpy

    tree = bpy.data.node_groups.new("DSH Linear Array", "GeometryNodeTree")
    try:
        _populate(tree, spec)
    except Exception:
        bpy.data.node_groups.remove(tree)
        raise
    return tree
