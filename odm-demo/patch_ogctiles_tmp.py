"""在容器 /tmp 中对 ogctiles.py 打最小补丁并做函数级干跑验证（不修改 /code）。"""

import importlib.util
import math
import os

SRC = "/code/opendm/ogctiles.py"
DST = "/tmp/ogctiles_patched.py"
ROOT = "/var/www/data/4d110a82-84df-4fcd-a348-5f4909261154"

src = open(SRC, encoding="utf-8").read()

# ---------------------------------------------------------------------------
# 1) 插入每块 reference_lla 解析函数
# ---------------------------------------------------------------------------
HELPER = '''def _reference_lla_for_tree(tree):
    """
    Derive the reference LLA for the current model from its own
    odm_georeferencing/coords.txt origin + proj.txt.

    In split mode every submodel is reconstructed in local coordinates
    (its own coords.txt origin), but opensfm/reference_lla.json is written
    from the project-level georef offset. Using the project-level LLA for
    Obj2Tiles makes all submodels collapse onto the project origin.
    """
    fallback = os.path.join(tree.opensfm, "reference_lla.json")
    coords_file = os.path.join(tree.odm_georeferencing, "coords.txt")
    proj_file = os.path.join(tree.odm_georeferencing, "proj.txt")
    if not (os.path.isfile(coords_file) and os.path.isfile(proj_file)):
        return fallback
    try:
        with open(coords_file) as f:
            lines = [ln.strip() for ln in f.read().splitlines() if ln.strip()]
        east, north = [float(v) for v in lines[1].split()[:2]]

        with open(proj_file) as f:
            proj4 = f.read().strip()

        from opendm import location
        from pyproj import CRS
        lon, lat = location.transform2(CRS.from_proj4(proj4), CRS.from_epsg(4326), east, north)
        log.ODM_INFO("Per-model reference_lla from coords.txt: %.10f, %.10f" % (lat, lon))
        return {"latitude": lat, "longitude": lon, "altitude": 0.0}
    except Exception as e:
        log.ODM_WARNING("Cannot derive per-model reference_lla (%s); falling back to %s" % (e, fallback))
        return fallback


'''
anchor = "def build_textured_model("
assert anchor in src, "anchor not found"
src = src.replace(anchor, HELPER + anchor, 1)

# ---------------------------------------------------------------------------
# 2) build_textured_model 支持 dict 形式的 reference_lla
# ---------------------------------------------------------------------------
OLD_READ = """    # Read reference_lla.json (if provided)
    if reference_lla is not None and os.path.isfile(reference_lla):
        try:
            with open(reference_lla) as f:
                reference_lla = json.loads(f.read())
                lat = reference_lla['latitude']
                lon = reference_lla['longitude']
                alt = reference_lla['altitude']
        except Exception as e:
            log.ODM_WARNING("Cannot read %s: %s" % (reference_lla, str(e)))
"""
NEW_READ = """    # Read reference_lla.json (if provided, or a dict derived per model)
    if isinstance(reference_lla, dict):
        lat = reference_lla.get('latitude', 0)
        lon = reference_lla.get('longitude', 0)
        alt = reference_lla.get('altitude', 0)
    elif reference_lla is not None and os.path.isfile(reference_lla):
        try:
            with open(reference_lla) as f:
                reference_lla = json.loads(f.read())
                lat = reference_lla['latitude']
                lon = reference_lla['longitude']
                alt = reference_lla['altitude']
        except Exception as e:
            log.ODM_WARNING("Cannot read %s: %s" % (reference_lla, str(e)))
"""
assert OLD_READ in src, "reference read block not found"
src = src.replace(OLD_READ, NEW_READ, 1)

# ---------------------------------------------------------------------------
# 3) build_3dtiles 使用每块自己的 reference_lla
# ---------------------------------------------------------------------------
OLD_CALL = '        reference_lla = os.path.join(tree.opensfm, "reference_lla.json")\n'
NEW_CALL = '        reference_lla = _reference_lla_for_tree(tree)\n'
assert OLD_CALL in src, "build_3dtiles reference line not found"
src = src.replace(OLD_CALL, NEW_CALL, 1)

open(DST, "w", encoding="utf-8").write(src)
print("[patch] written:", DST)

# ---------------------------------------------------------------------------
# 4) 函数级干跑验证
# ---------------------------------------------------------------------------
spec = importlib.util.spec_from_file_location("ogctiles_patched", DST)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class Tree:
    def __init__(self, base):
        self.opensfm = os.path.join(base, "opensfm")
        self.odm_georeferencing = os.path.join(base, "odm_georeferencing")


A = 6378137.0
F = 1 / 298.257223563
E2 = F * (2 - F)


def ecef(lat, lon):
    la, lo = math.radians(lat), math.radians(lon)
    n = A / math.sqrt(1 - E2 * math.sin(la) ** 2)
    return [n * math.cos(la) * math.cos(lo), n * math.cos(la) * math.sin(lo), n * (1 - E2) * math.sin(la)]


def r_from_transform(t):
    return [[t[0], t[1], t[2]], [t[4], t[5], t[6]], [t[8], t[9], t[10]]]


def r_transpose(axes, v):
    return [
        sum(axes[0][k] * v[k] for k in range(3)),
        sum(axes[1][k] * v[k] for k in range(3)),
        sum(axes[2][k] * v[k] for k in range(3)),
    ]


import json
# ODM 根目录没有合并模型 tileset；用子块 0 的 tileset 读取项目级 ENU→ECEF 基
root_json = json.load(open(os.path.join(ROOT, "submodels/submodel_0000/3d_tiles/model/tileset.json")))
T = root_json["root"]["transform"]
axes = r_from_transform(T)

roots = {"proj": ROOT}
for i in range(4):
    roots[str(i)] = os.path.join(ROOT, "submodels", f"submodel_000{i}")

print("\n=== 干跑验证：补丁计算出的每块 reference_lla 与 ENU 偏移 ===")
ecef_proj = None
results = {}
for key, base in roots.items():
    tree = Tree(base)
    ref = mod._reference_lla_for_tree(tree)
    if isinstance(ref, dict):
        lat, lon = ref["latitude"], ref["longitude"]
    else:
        d = json.load(open(ref))
        lat, lon = d["latitude"], d["longitude"]
    results[key] = (lat, lon, ecef(lat, lon))
    print(f"{key:>4}: lat={lat:.10f} lon={lon:.10f}")

ecef_proj = results["proj"][2]
print()
for i in range(4):
    delta = [results[str(i)][2][k] - ecef_proj[k] for k in range(3)]
    local = r_transpose(axes, delta)
    print(f"submodel_000{i} 补丁偏移(东,北,上): ({local[0]:+.2f}, {local[1]:+.2f}, {local[2]:+.2f})")
