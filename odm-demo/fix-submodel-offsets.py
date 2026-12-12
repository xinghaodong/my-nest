"""
修复 ODM split 模式下 4 个子块 3D Tiles 模型"叠罗汉"问题。

根因：子块 OBJ 是局部坐标（以子块原点为 0），但 Obj2Tiles 用项目级 lat/lon 生成
tileset，导致 4 块模型全部定位到项目原点附近，丢失各自的南北偏移。

修复：
1. 用每块 coords.txt 的 UTM 原点与项目原点，经 WGS84 经纬度精确计算 ECEF 差，
   再投影到项目 ENU 基，得到每块精确的局部平移（不用 UTM 平面差近似，避免收敛角误差）；
2. 根 tileset：给每个 submodel_xxxx 的顶层 children 加局部平移 transform；
3. 根 tileset：重算 root.boundingVolume.box 为 4 块平移后的 AABB 并集；
4. 子块 tileset：同步右乘修正 root.transform 平移，保证单块加载也正确。

对 model（b3dm）与 model_ktx2（glb）两份目录都执行，修改前自动备份。
"""

import json
import math
import os
import shutil
import sys

A_WGS84 = 6378137.0
F_WGS84 = 1 / 298.257223563
E2 = F_WGS84 * (2 - F_WGS84)

# 由 pyproj(EPSG:32649 -> EPSG:4326) 转出的 5 个原点
GEO_ORIGINS = {
    "proj": (37.19921540187113, 112.1456982491076),
    "0": (37.20725900244985, 112.15184877994967),
    "1": (37.19456898847554, 112.14428723716713),
    "2": (37.20137144828108, 112.14737598942313),
    "3": (37.197300946177414, 112.14233411919734),
}

SUBMODELS = [0, 1, 2, 3]


def geodetic_to_ecef(lat_deg, lon_deg, h=0.0):
    lat = math.radians(lat_deg)
    lon = math.radians(lon_deg)
    n = A_WGS84 / math.sqrt(1 - E2 * math.sin(lat) ** 2)
    return [
        (n + h) * math.cos(lat) * math.cos(lon),
        (n + h) * math.cos(lat) * math.sin(lon),
        (n * (1 - E2) + h) * math.sin(lat),
    ]


def r_from_transform(t):
    """列主序 4x4 -> 3 列（局部 X/Y/Z 轴在 ECEF 的分量）"""
    return [
        [t[0], t[1], t[2]],
        [t[4], t[5], t[6]],
        [t[8], t[9], t[10]],
    ]


def r_transpose(local_axis_columns, vec):
    """R^T × v：把 ECEF 差投影到局部 ENU 轴"""
    return [
        local_axis_columns[0][0] * vec[0] + local_axis_columns[0][1] * vec[1] + local_axis_columns[0][2] * vec[2],
        local_axis_columns[1][0] * vec[0] + local_axis_columns[1][1] * vec[1] + local_axis_columns[1][2] * vec[2],
        local_axis_columns[2][0] * vec[0] + local_axis_columns[2][1] * vec[1] + local_axis_columns[2][2] * vec[2],
    ]


def r_times(local_axis_columns, local_vec):
    """R × v：把局部偏移转回 ECEF"""
    return [
        local_axis_columns[0][0] * local_vec[0] + local_axis_columns[1][0] * local_vec[1] + local_axis_columns[2][0] * local_vec[2],
        local_axis_columns[0][1] * local_vec[0] + local_axis_columns[1][1] * local_vec[1] + local_axis_columns[2][1] * local_vec[2],
        local_axis_columns[0][2] * local_vec[0] + local_axis_columns[1][2] * local_vec[1] + local_axis_columns[2][2] * local_vec[2],
    ]


def box_corners(box):
    cx, cy, cz, hxx, hxy, hxz, hyx, hyy, hyz, hzx, hzy, hzz = box
    corners = []
    for sx in (-1, 1):
        for sy in (-1, 1):
            for sz in (-1, 1):
                corners.append([
                    cx + sx * hxx + sy * hyx + sz * hzx,
                    cy + sx * hxy + sy * hyy + sz * hzy,
                    cz + sx * hxz + sy * hyz + sz * hzz,
                ])
    return corners


def corners_to_box(corners):
    xs = [c[0] for c in corners]
    ys = [c[1] for c in corners]
    zs = [c[2] for c in corners]
    return [
        (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2, (min(zs) + max(zs)) / 2,
        (max(xs) - min(xs)) / 2, 0, 0,
        0, (max(ys) - min(ys)) / 2, 0,
        0, 0, (max(zs) - min(zs)) / 2,
    ]


def translate_matrix(dx, dy, dz):
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, dx, dy, dz, 1]


def backup(path, backup_dir):
    os.makedirs(backup_dir, exist_ok=True)
    shutil.copy2(path, os.path.join(backup_dir, os.path.basename(os.path.dirname(path)) + "-tileset.json.bak"))


def fix_directory(model_root, backup_dir):
    root_path = os.path.join(model_root, "tileset.json")
    root_json = json.load(open(root_path, encoding="utf-8"))
    root = root_json["root"]
    transform = root.get("transform")
    if not transform:
        raise RuntimeError(f"根 tileset 缺少 transform: {root_path}")

    axes = r_from_transform(transform)
    ecef_proj = geodetic_to_ecef(*GEO_ORIGINS["proj"])
    ecef_tileset = [transform[12], transform[13], transform[14]]
    print(f"\n=== {os.path.basename(model_root)} ===")
    print(f"tileset 平移 vs 项目 ECEF(h=0) 差: {[round(a-b,1) for a,b in zip(ecef_tileset, ecef_proj)]} (应仅高程差)")

    offsets = {}
    for i in SUBMODELS:
        ecef_i = geodetic_to_ecef(*GEO_ORIGINS[str(i)])
        delta = [a - b for a, b in zip(ecef_i, ecef_proj)]
        local = r_transpose(axes, delta)
        offsets[i] = local
        print(f"submodel_000{i} 局部偏移(东,北,上): ({local[0]:+.2f}, {local[1]:+.2f}, {local[2]:+.2f})")

    # 1) 给每个子块的顶层 children 加平移
    children = root.get("children") or []
    patched = 0
    for child in children:
        content = child.get("content")
        uri = content.get("uri") if isinstance(content, dict) else None
        if not uri:
            continue
        prefix = uri.split("/")[0]
        if not prefix.startswith("submodel_"):
            continue
        idx = int(prefix.split("_")[1])
        if idx not in offsets:
            continue
        local = offsets[idx]
        child["transform"] = translate_matrix(local[0], local[1], local[2])
        patched += 1
    print(f"已给 {patched} 个顶层 children 加偏移 transform")

    # 2) 重算 root.boundingVolume.box 为 4 块平移后的 AABB 并集
    all_corners = []
    for i in SUBMODELS:
        sub_tileset_path = os.path.join(model_root, f"submodel_000{i}", "tileset.json")
        if not os.path.exists(sub_tileset_path):
            continue
        sub_json = json.load(open(sub_tileset_path, encoding="utf-8"))
        sub_box = sub_json["root"]["boundingVolume"]["box"]
        local = offsets[i]
        for c in box_corners(sub_box):
            all_corners.append([c[0] + local[0], c[1] + local[1], c[2] + local[2]])
    root["boundingVolume"] = {"box": corners_to_box(all_corners)}
    # 3) 确保 refine ADD
    root["refine"] = "ADD"

    backup(root_path, backup_dir)
    json.dump(root_json, open(root_path, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"根 boundingVolume 已重算: 尺寸 {[round(root['boundingVolume']['box'][3],1), round(root['boundingVolume']['box'][7],1), round(root['boundingVolume']['box'][11],1)]} | refine={root['refine']}")

    # 4) 子块 root.transform 右乘修正
    for i in SUBMODELS:
        sub_path = os.path.join(model_root, f"submodel_000{i}", "tileset.json")
        if not os.path.exists(sub_path):
            continue
        sub_json = json.load(open(sub_path, encoding="utf-8"))
        sub_root = sub_json["root"]
        t = sub_root.get("transform")
        if not t:
            continue
        ecef_delta = r_times(axes, offsets[i])
        new_t = list(t)
        new_t[12] = t[12] + ecef_delta[0]
        new_t[13] = t[13] + ecef_delta[1]
        new_t[14] = t[14] + ecef_delta[2]
        sub_root["transform"] = new_t
        backup(sub_path, backup_dir)
        json.dump(sub_json, open(sub_path, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("子块 root.transform 已同步修正")


def main():
    models_dir = sys.argv[1] if len(sys.argv) > 1 else r"D:\xuexi\nodes\nest\my-nest\uploads\models\4d110a82-84df-4fcd-a348-5f4909261154"
    backup_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test", "tileset-backup")
    for sub in ("model", "model_ktx2"):
        root = os.path.join(models_dir, "3d_tiles", sub)
        if os.path.exists(os.path.join(root, "tileset.json")):
            fix_directory(root, backup_dir)
        else:
            print(f"跳过（不存在）: {root}")
    print("\n完成。备份目录:", backup_dir)


if __name__ == "__main__":
    main()
