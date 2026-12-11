# -*- coding: utf-8 -*-
"""GLB（glTF 2.0 二进制）写出与读回 —— deliver 的第三种 fmt，口径与 obj/stl 一致。

为什么不走 bpy.ops.export_scene.gltf：deliver 的几何已经是内存里**求值后 + 归一化过**的三角面，
官方导出器要么先把副本 append 进场景（污染主场景 / 多出对象），要么把这里算好的归一化记录丢掉。
自己写能让"文件里的数字 = 回执里的数字 = manifest 里的数字"，verify 才有东西可对拍。

坐标：Blender 世界系 **Z-up 原样写出**（与 OBJ/STL 同口径，未做 Y-up 转换）；glTF 惯例是 Y-up，
下游若严格按规范会看到模型躺倒 —— 这条诚实边界写在回执的 axes 与 boundary 里。
"""
from .common import *  # noqa: F401,F403

_GLB_MAGIC = b"glTF"
_GLB_JSON = 0x4E4F534A
_GLB_BIN = 0x004E4942
_GLB_FLOAT = 5126
_GLB_TRIANGLES = 4


def _glb_chunk(blob, ctype, fill):
    """GLB 分块：长度必须 4 字节对齐（JSON 补空格、BIN 补 0）。"""
    pad = (4 - (len(blob) % 4)) % 4
    data = bytes(blob) + fill * pad
    return struct.pack("<II", len(data), int(ctype)) + data


def _glb_pbr(m):
    """材质 → pbrMetallicRoughness（Kd 当 baseColor；取不到粗糙度/金属度就用 glTF 默认 1.0）。"""
    kd = list(m.get("kd") or [0.8, 0.8, 0.8])[:3]
    while len(kd) < 3:
        kd.append(0.8)
    rough = m.get("rough")
    metal = m.get("metal")
    return {"baseColorFactor": [float(kd[0]), float(kd[1]), float(kd[2]), 1.0],
            "metallicFactor": float(metal) if metal is not None else 1.0,
            "roughnessFactor": float(rough) if rough is not None else 1.0}


def _dv_write_glb(path, parts, mats, name):
    """把 parts（三角面 + 面法线，非索引展开）写成单文件 GLB；返回回执用的计数。

    每个 part 一个 node/mesh，一条 primitive（mode=4 TRIANGLES，POSITION + NORMAL，可选 material）。
    顶点按面展开（每个三角面 3 个顶点）：面法线在共享顶点上会冲突，展开是唯一不撒谎的写法。
    """
    doc = {"asset": {"version": "2.0", "generator": "dsh-deliver %d" % DELIVER_VERSION,
                     "extras": {"name": str(name),
                                "axes": "Z-up（Blender 世界系原样写出，未做 Y-up 转换）",
                                "normals": "每个三角面一条几何面法线"}},
           "scene": 0, "scenes": [{"nodes": []}], "nodes": [], "meshes": [],
           "materials": [], "accessors": [], "bufferViews": [], "buffers": []}
    mat_index = {}
    for m in mats or []:
        mat_index[str(m.get("ref"))] = len(doc["materials"])
        doc["materials"].append({"name": str(m.get("ref")), "pbrMetallicRoughness": _glb_pbr(m)})
    bin_blob = bytearray()
    n_tri = n_vert = 0

    def _view(blob, target):
        doc["bufferViews"].append({"buffer": 0, "byteOffset": len(bin_blob), "byteLength": len(blob),
                                   "target": int(target)})
        bin_blob.extend(blob)
        return len(doc["bufferViews"]) - 1

    def _vec3_accessor(values, target):
        """VEC3/FLOAT accessor（min/max 取打包后的 float32 值：文件里的数就是账上的数）。"""
        flat = [float(c) for v in values for c in v]
        packed = struct.pack("<%df" % len(flat), *flat)
        got = struct.unpack("<%df" % len(flat), packed)
        lo = [min(got[i::3]) for i in range(3)]
        hi = [max(got[i::3]) for i in range(3)]
        doc["accessors"].append({"bufferView": _view(packed, target), "componentType": _GLB_FLOAT,
                                 "count": len(values), "type": "VEC3", "min": lo, "max": hi})
        return len(doc["accessors"]) - 1

    for part in parts or []:
        verts = part.get("verts") or []
        faces = part.get("faces") or []
        if not faces or not verts:
            continue
        normals = part.get("normals") or []
        pos, nrm = [], []
        for fi, face in enumerate(faces):
            n = normals[fi] if fi < len(normals) else (0.0, 0.0, 1.0)
            for vi in face:
                if vi < 0 or vi >= len(verts):
                    raise ValueError("part %s 的三角面引用了不存在的顶点：%r" % (part.get("name"), vi))
                pos.append(verts[vi])
                nrm.append(n)
        ai_pos = _vec3_accessor(pos, 34962)
        ai_nrm = _vec3_accessor(nrm, 34962)
        prim = {"attributes": {"POSITION": ai_pos, "NORMAL": ai_nrm}, "mode": _GLB_TRIANGLES}
        ref = part.get("material_ref")
        if ref is not None and str(ref) in mat_index:
            prim["material"] = mat_index[str(ref)]
        doc["meshes"].append({"name": str(part.get("name")),
                              "primitives": [prim]})
        doc["nodes"].append({"name": str(part.get("name")), "mesh": len(doc["meshes"]) - 1})
        n_tri += len(faces)
        n_vert += len(pos)
    doc["scenes"][0]["nodes"] = list(range(len(doc["nodes"])))
    if bin_blob:                     # 空场景不写 buffer/BIN chunk（glTF 的 byteLength 必须 ≥ 1）
        doc["buffers"].append({"byteLength": len(bin_blob)})
    js = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    chunks = _glb_chunk(js, _GLB_JSON, b" ")
    if bin_blob:
        chunks += _glb_chunk(bin_blob, _GLB_BIN, b"\x00")
    total = 12 + len(chunks)
    with open(path, "wb") as fh:
        fh.write(_GLB_MAGIC)
        fh.write(struct.pack("<II", 2, total))
        fh.write(chunks)
    return {"triangles": int(n_tri), "vertices": int(n_vert), "nodes": len(doc["nodes"]),
            "meshes": len(doc["meshes"]), "materials": len(doc["materials"]),
            "bytes": os.path.getsize(path), "axes": "Z-up"}


def _glb_read(path):
    """读回 GLB → (doc, blob, size)；坏文件抛 ValueError（调用方转成 ok:false 的检查项）。"""
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        head = fh.read(12)
        if len(head) < 12:
            raise ValueError("文件只有 %d 字节，装不下 12 字节 GLB 头" % len(head))
        if head[:4] != _GLB_MAGIC:
            raise ValueError("GLB 魔数不是 b'glTF'（拿到 %r）" % head[:4])
        version, total = struct.unpack("<II", head[4:12])
        if total != size:
            raise ValueError("GLB 头声明 %d 字节，实际 %d 字节" % (total, size))
        raw = fh.read(8)
        if len(raw) < 8:
            raise ValueError("缺 JSON chunk 头")
        jlen, jtype = struct.unpack("<II", raw)
        if jtype != _GLB_JSON:
            raise ValueError("第一个 chunk 不是 JSON（type=0x%08x）" % jtype)
        js = fh.read(jlen)
        doc = json.loads(js.decode("utf-8"))
        blob = b""
        rest = fh.read(8)
        if len(rest) == 8:
            blen, btype = struct.unpack("<II", rest)
            if btype != _GLB_BIN:
                raise ValueError("第二个 chunk 不是 BIN（type=0x%08x）" % btype)
            blob = fh.read(blen)
    if not isinstance(doc, dict):
        raise ValueError("JSON chunk 不是对象")
    return doc, blob, size, int(version)


def _glb_floats(doc, blob, acc_index):
    """accessor → 扁平 float 列表（只服务本模块写出的 VEC3/FLOAT）。"""
    acc = (doc.get("accessors") or [])[int(acc_index)]
    if int(acc.get("componentType") or 0) != _GLB_FLOAT or str(acc.get("type")) != "VEC3":
        raise ValueError("accessor %d 不是 VEC3/FLOAT" % int(acc_index))
    view = (doc.get("bufferViews") or [])[int(acc.get("bufferView") or 0)]
    start = int(view.get("byteOffset") or 0) + int(acc.get("byteOffset") or 0)
    n = int(acc.get("count") or 0) * 3
    need = start + n * 4
    if n <= 0 or len(blob) < need:
        raise ValueError("buffer 不够长：需要 %d 字节，实际 %d" % (need, len(blob)))
    return list(struct.unpack_from("<%df" % n, blob, start))


def _dv_scan_glb(path):
    """读回 GLB 自己数：版本 / 三角面 / node / mesh / material + 从 POSITION 重算 bbox。

    与 _dv_scan_obj / _dv_scan_stl 同口径：不信清单的自述，全部从文件本身重算。
    """
    out = {"bytes": os.path.getsize(path), "triangles": None, "version": None,
           "nodes": 0, "meshes": 0, "materials": 0, "vertices": 0}
    try:
        doc, blob, _size, version = _glb_read(path)
        out["version"] = version
        out["nodes"] = len(doc.get("nodes") or [])
        out["meshes"] = len(doc.get("meshes") or [])
        out["materials"] = len(doc.get("materials") or [])
        lo = [1e30, 1e30, 1e30]
        hi = [-1e30, -1e30, -1e30]
        tris = 0
        verts = 0
        for mesh in doc.get("meshes") or []:
            for prim in (mesh or {}).get("primitives") or []:
                attrs = (prim or {}).get("attributes") or {}
                if int((prim or {}).get("mode", _GLB_TRIANGLES)) != _GLB_TRIANGLES:
                    raise ValueError("primitive mode=%r 不是 TRIANGLES" % (prim or {}).get("mode"))
                if int(attrs.get("POSITION", -1)) < 0:
                    raise ValueError("primitive 没有 POSITION attribute")
                if int(prim.get("indices", -1)) >= 0:
                    idx = doc["accessors"][int(prim["indices"])]
                    count = int(idx.get("count") or 0)
                else:
                    count = int(doc["accessors"][int(attrs["POSITION"])].get("count") or 0)
                tris += count // 3
                flat = _glb_floats(doc, blob, attrs["POSITION"])
                verts += len(flat) // 3
                for i in range(3):
                    if flat:
                        lo[i] = min(lo[i], min(flat[i::3]))
                        hi[i] = max(hi[i], max(flat[i::3]))
        out["triangles"] = int(tris)
        out["vertices"] = int(verts)
        if hi[0] > -1e29:
            out["bbox_min"] = [_dv_r(x) for x in lo]
            out["bbox_max"] = [_dv_r(x) for x in hi]
            out["longest_edge"] = _dv_r(max(hi[i] - lo[i] for i in range(3)))
        return out
    except Exception as e:
        out["error"] = "%s: %s" % (type(e).__name__, str(e)[:200])
        return out


__all__ = [name for name in list(globals()) if not name.startswith("__")]
