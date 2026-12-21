import array
import os
import shutil
import json
import math
from modules import io
from modules import log
from modules import system
from modules import types
from modules.entwine import build_entwine
import fiona
import numpy as np
import shapely
from shapely.geometry import shape
from shapely.ops import transform as shapely_transform, unary_union


def _get_env_float(name, default):
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw)
        return val if math.isfinite(val) and val > 0 else default
    except ValueError:
        log.WARNING("Invalid %s=%r; using default %s" % (name, raw, default))
        return default


def _get_env_nonneg_float(name, default):
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw)
        return val if math.isfinite(val) and val >= 0 else default
    except ValueError:
        log.WARNING("Invalid %s=%r; using default %s" % (name, raw, default))
        return default


def _get_env_signed_float(name, default):
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw)
        return val if math.isfinite(val) else default
    except ValueError:
        log.WARNING("Invalid %s=%r; using default %s" % (name, raw, default))
        return default


def _get_env_int(name, default, minimum=1, maximum=None):
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = int(raw)
        if val < minimum:
            return minimum
        if maximum is not None and val > maximum:
            return maximum
        return val
    except ValueError:
        log.WARNING("Invalid %s=%r; using default %s" % (name, raw, default))
        return default


def _get_env_bool(name, default=True):
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off")


def _read_reference_lla_json(path):
    if not path or not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        lat = float(data["latitude"])
        lon = float(data["longitude"])
        alt = float(data.get("altitude", 0.0) or 0.0)
        if math.isfinite(lat) and math.isfinite(lon) and math.isfinite(alt):
            return {"latitude": lat, "longitude": lon, "altitude": alt}
    except Exception as e:
        log.WARNING("Cannot read %s: %s" % (path, str(e)))
    return None


def _is_split_submodel(tree):
    parent = os.path.dirname(os.path.abspath(tree.root_path))
    return os.path.basename(parent) == "submodels"


def _per_model_reference_lla(tree):
    fallback = os.path.join(tree.opensfm, "reference_lla.json")
    coords_file = os.path.join(tree.odm_georeferencing, "coords.txt")
    proj_file = os.path.join(tree.odm_georeferencing, "proj.txt")
    if not (os.path.isfile(coords_file) and os.path.isfile(proj_file)):
        return fallback
    try:
        with open(coords_file, "r", encoding="utf-8") as f:
            lines = [ln.strip() for ln in f.read().splitlines() if ln.strip()]
        east, north = [float(v) for v in lines[1].split()[:2]]

        with open(proj_file, "r", encoding="utf-8") as f:
            proj4 = f.read().strip()

        from modules import location
        from pyproj import CRS
        lon, lat = location.transform2(CRS.from_proj4(proj4), CRS.from_epsg(4326), east, north)
        log.INFO("Per-model reference_lla from coords.txt: %.10f, %.10f" % (lat, lon))
        return {"latitude": lat, "longitude": lon, "altitude": 0.0}
    except Exception as e:
        log.WARNING("Cannot derive per-model reference_lla (%s); falling back to %s" % (e, fallback))
        return fallback


def _reference_lla_for_tree(tree):
    """
    Resolve reference LLA for 3D Tiles export.

    For split submodels, prefer project-root opensfm/reference_lla.json so
    every submodel shares the exact same true-north ENU tangent frame once OBJ
    vertices are reprojected from submodel-local UTM to unified ENU.
    """
    if _is_split_submodel(tree):
        project_root = os.path.dirname(os.path.dirname(os.path.abspath(tree.root_path)))
        project_ref_path = os.path.join(project_root, "opensfm", "reference_lla.json")
        project_ref = _read_reference_lla_json(project_ref_path)
        if project_ref is not None:
            log.INFO(
                "Using project-unified reference_lla: %.10f, %.10f, %.2f"
                % (project_ref["latitude"], project_ref["longitude"], project_ref["altitude"])
            )
            return project_ref, True
        log.WARNING(
            "Project-level %s missing in split mode; falling back to per-submodel reference (meridian convergence offset may remain)"
            % project_ref_path
        )

    return _per_model_reference_lla(tree), False


def _ecef_enu_frame(lat0, lon0, alt0):
    from pyproj import CRS, Transformer

    t_lla_ecef = Transformer.from_crs(CRS.from_epsg(4326), CRS.from_epsg(4978), always_xy=True)
    ox, oy, oz = t_lla_ecef.transform(lon0, lat0, alt0)
    origin_ecef = np.array([ox, oy, oz], dtype=np.float64)

    lat_r = math.radians(lat0)
    lon_r = math.radians(lon0)
    R_ecef_to_enu = np.array([
        [-math.sin(lon_r), math.cos(lon_r), 0.0],
        [-math.sin(lat_r) * math.cos(lon_r), -math.sin(lat_r) * math.sin(lon_r), math.cos(lat_r)],
        [math.cos(lat_r) * math.cos(lon_r), math.cos(lat_r) * math.sin(lon_r), math.sin(lat_r)],
    ], dtype=np.float64)
    return origin_ecef, R_ecef_to_enu


class _SubmodelUtmToEnuTransformer:
    """Reprojects submodel-local UTM OBJ vertices into unified true-north ENU."""

    def __init__(self, east_off, north_off, proj4_str, lat0, lon0, alt0):
        from pyproj import CRS, Transformer

        self.east_off = float(east_off)
        self.north_off = float(north_off)
        self.t_utm_ecef = Transformer.from_crs(
            CRS.from_proj4(proj4_str), CRS.from_epsg(4978), always_xy=True
        )
        self.origin_ecef, self.R = _ecef_enu_frame(lat0, lon0, alt0)

    def transform_points(self, pts):
        if len(pts) == 0:
            return pts
        utm_x = pts[:, 0] + self.east_off
        utm_y = pts[:, 1] + self.north_off
        utm_z = pts[:, 2]
        ex, ey, ez = self.t_utm_ecef.transform(utm_x, utm_y, utm_z)
        ecef = np.column_stack((ex, ey, ez))
        return (ecef - self.origin_ecef) @ self.R.T

    def local_normal_rotation(self, center_pt):
        step = 10.0
        probe = np.array([
            center_pt,
            center_pt + np.array([step, 0.0, 0.0]),
            center_pt + np.array([0.0, step, 0.0]),
            center_pt + np.array([0.0, 0.0, step]),
        ], dtype=np.float64)
        out = self.transform_points(probe)
        J = np.column_stack([
            (out[1] - out[0]) / step,
            (out[2] - out[0]) / step,
            (out[3] - out[0]) / step,
        ])
        U, _, Vt = np.linalg.svd(J)
        R_loc = U @ Vt
        if np.linalg.det(R_loc) < 0:
            U[:, -1] *= -1
            R_loc = U @ Vt
        return R_loc


def _create_utm_to_enu_transformer(tree, lat0, lon0, alt0):
    coords_file = os.path.join(tree.odm_georeferencing, "coords.txt")
    proj_file = os.path.join(tree.odm_georeferencing, "proj.txt")
    if not (os.path.isfile(coords_file) and os.path.isfile(proj_file)):
        return None
    try:
        with open(coords_file, "r", encoding="utf-8") as f:
            lines = [ln.strip() for ln in f.read().splitlines() if ln.strip()]
        if len(lines) < 2:
            return None
        east_off, north_off = [float(v) for v in lines[1].split()[:2]]
        with open(proj_file, "r", encoding="utf-8") as f:
            proj4_str = f.read().strip()
        if not proj4_str:
            return None
        return _SubmodelUtmToEnuTransformer(east_off, north_off, proj4_str, lat0, lon0, alt0)
    except Exception as e:
        log.WARNING("Cannot initialize UTM->ENU reprojection (%s); keeping raw OBJ coordinates" % str(e))
        return None


def _rodrigues_to_matrix(rvec):
    theta = float(np.linalg.norm(rvec))
    if theta < 1e-12:
        return np.eye(3, dtype=np.float64)
    k = rvec / theta
    K = np.array([
        [0.0, -k[2], k[1]],
        [k[2], 0.0, -k[0]],
        [-k[1], k[0], 0.0],
    ], dtype=np.float64)
    return np.eye(3, dtype=np.float64) + math.sin(theta) * K + (1.0 - math.cos(theta)) * (K @ K)


def _load_sibling_shots_in_unified_enu(submodels_dir, lat0, lon0, alt0):
    """
    Load every submodel's aligned camera shots in unified project ENU.

    ODM's run_opensfm stage moves the topocentric ENU reconstruction.json to
    reconstruction.topocentric.json before writing UTM-offset geocoords into
    reconstruction.json. Always prefer reconstruction.topocentric.json when
    present; if missing, reconstruction.json is still topocentric (unexported).
    """
    origin_ecef, R_target = _ecef_enu_frame(lat0, lon0, alt0)
    shots_by_submodel = {}
    img_owners = {}

    for entry in sorted(os.listdir(submodels_dir)):
        sub_dir = os.path.join(submodels_dir, entry)
        if not os.path.isdir(sub_dir):
            continue
        topo_recon = os.path.join(sub_dir, "opensfm", "reconstruction.topocentric.json")
        raw_recon = os.path.join(sub_dir, "opensfm", "reconstruction.json")
        recon_file = topo_recon if os.path.isfile(topo_recon) else raw_recon
        if not os.path.isfile(recon_file):
            continue

        sub_ref = _read_reference_lla_json(os.path.join(sub_dir, "opensfm", "reference_lla.json"))
        if sub_ref is not None:
            sub_origin_ecef, R_sub = _ecef_enu_frame(
                sub_ref["latitude"], sub_ref["longitude"], sub_ref["altitude"]
            )
            same_frame = (
                abs(sub_ref["latitude"] - lat0) < 1e-11
                and abs(sub_ref["longitude"] - lon0) < 1e-11
                and abs(sub_ref["altitude"] - alt0) < 1e-6
            )
        else:
            sub_origin_ecef, R_sub = origin_ecef, R_target
            same_frame = True

        try:
            with open(recon_file, "r", encoding="utf-8") as f:
                recons = json.load(f)
        except Exception as e:
            log.WARNING("Cannot read %s for split clipping: %s" % (recon_file, e))
            continue

        sub_shots = []
        for recon in recons if isinstance(recons, list) else []:
            for img_name, shot in (recon.get("shots") or {}).items():
                rot = shot.get("rotation")
                trans = shot.get("translation")
                if not rot or not trans:
                    continue
                R_cam = _rodrigues_to_matrix(np.asarray(rot, dtype=np.float64))
                pos_sub = -R_cam.T @ np.asarray(trans, dtype=np.float64)
                if same_frame:
                    pos_proj = pos_sub
                else:
                    pos_ecef = sub_origin_ecef + (R_sub.T @ pos_sub)
                    pos_proj = R_target @ (pos_ecef - origin_ecef)
                sub_shots.append((img_name, float(pos_proj[0]), float(pos_proj[1])))
                img_owners.setdefault(img_name, set()).add(entry)

        if sub_shots:
            shots_by_submodel[entry] = sub_shots

    return shots_by_submodel, img_owners


def _load_cluster_base_shots(submodels_dir, shots_by_submodel, lat0, lon0, alt0):
    clusters_file = os.path.join(submodels_dir, "opensfm", "clusters.geojson")
    if not os.path.isfile(clusters_file):
        return None
    try:
        with open(clusters_file, "r", encoding="utf-8") as f:
            fc = json.load(f)
        features = fc.get("features") if isinstance(fc, dict) else None
        if not features:
            return None

        shot_lookup = {
            sub_name: {img: (x, y) for (img, x, y) in lst}
            for sub_name, lst in shots_by_submodel.items()
        }
        origin_ecef, R_target = _ecef_enu_frame(lat0, lon0, alt0)
        from pyproj import CRS, Transformer
        t_lla_ecef = Transformer.from_crs(CRS.from_epsg(4326), CRS.from_epsg(4978), always_xy=True)

        grouped = {}
        for feat in features:
            props = feat.get("properties") or {}
            geom = feat.get("geometry") or {}
            coords = geom.get("coordinates") or []
            img_name = props.get("name")
            sub_idx = props.get("submodel")
            if img_name is None or sub_idx is None:
                continue
            sub_name = "submodel_%04d" % int(sub_idx)
            if sub_name not in shots_by_submodel:
                continue
            xy = shot_lookup.get(sub_name, {}).get(img_name)
            if xy is None and len(coords) >= 2:
                ex, ey, ez = t_lla_ecef.transform(float(coords[0]), float(coords[1]), alt0)
                enu = R_target @ (np.array([ex, ey, ez], dtype=np.float64) - origin_ecef)
                xy = (float(enu[0]), float(enu[1]))
            if xy is not None:
                grouped.setdefault(sub_name, []).append(xy)

        if all(grouped.get(s) for s in shots_by_submodel):
            return {s: np.asarray(pts, dtype=np.float64) for s, pts in grouped.items()}
    except Exception as e:
        log.WARNING("Cannot read %s for split clipping (%s); using exclusive shots" % (clusters_file, e))
    return None


def _load_sibling_bounds_coverage(submodels_dir, cur_name, lat0, lon0, alt0):
    """
    Build the eroded 2D coverage polygon of all sibling submodels in unified ENU.
    Triangles with any vertex outside sibling coverage are preserved intact so
    outer edges/shorelines reconstructed by only one submodel never get notched.
    """
    from pyproj import CRS, Transformer

    origin_ecef, R_target = _ecef_enu_frame(lat0, lon0, alt0)
    crs_ecef = CRS.from_epsg(4978)
    sibling_polys = []

    for entry in sorted(os.listdir(submodels_dir)):
        if entry == cur_name:
            continue
        sub_dir = os.path.join(submodels_dir, entry)
        bounds_file = os.path.join(sub_dir, "odm_georeferencing", "odm_georeferenced_model.bounds.gpkg")
        if not (os.path.isdir(sub_dir) and os.path.isfile(bounds_file)):
            continue
        try:
            with fiona.open(bounds_file, "r") as f:
                if len(f) == 0 or not f.crs:
                    continue
                src_crs = CRS.from_user_input(f.crs)
                t_ecef = Transformer.from_crs(src_crs, crs_ecef, always_xy=True)

                def _to_enu(x, y, z=None):
                    # Shapely passes either scalars or arrays
                    x_arr = np.asarray(x, dtype=np.float64)
                    y_arr = np.asarray(y, dtype=np.float64)
                    z_arr = np.zeros_like(x_arr)
                    ex, ey, ez = t_ecef.transform(x_arr, y_arr, z_arr)
                    ecef = np.column_stack((np.asarray(ex), np.asarray(ey), np.asarray(ez)))
                    enu = (ecef - origin_ecef) @ R_target.T
                    if np.ndim(x) == 0:
                        return float(enu[0, 0]), float(enu[0, 1])
                    return enu[:, 0], enu[:, 1]

                for feat in f:
                    geom = shape(feat["geometry"])
                    if geom.is_empty:
                        continue
                    poly_enu = shapely_transform(_to_enu, geom)
                    if not poly_enu.is_valid:
                        poly_enu = poly_enu.buffer(0)
                    if not poly_enu.is_empty:
                        sibling_polys.append(poly_enu)
        except Exception as e:
            log.WARNING("Cannot read sibling bounds %s (%s); skipping coverage guard for %s" % (bounds_file, e, entry))

    if not sibling_polys:
        return None

    merged = unary_union(sibling_polys)
    erode_m = _get_env_nonneg_float("ODM_3D_TILES_SPLIT_BOUND_ERODE", 1.5)
    cov = merged.buffer(-erode_m) if erode_m > 0 else merged
    if cov.is_empty:
        return None
    return cov


def _create_split_clipper(tree, lat0, lon0, alt0):
    """
    Returns clip_eval(xy_enu) -> (scores, cov_mask) where:
      - scores[i] = d_other(v_i) - d_self(v_i) + clip_margin
      - cov_mask[i] = True if v_i lies strictly inside sibling submodels' reconstructed bounds
    """
    if not _is_split_submodel(tree) or not _get_env_bool("ODM_3D_TILES_SPLIT_CLIP", True):
        return None

    submodels_dir = os.path.dirname(os.path.abspath(tree.root_path))
    cur_name = os.path.basename(os.path.abspath(tree.root_path))
    shots_by_submodel, img_owners = _load_sibling_shots_in_unified_enu(submodels_dir, lat0, lon0, alt0)

    if len(shots_by_submodel) <= 1 or cur_name not in shots_by_submodel:
        return None

    cluster_pts = _load_cluster_base_shots(submodels_dir, shots_by_submodel, lat0, lon0, alt0)

    def _symmetric_generator_xy(sub_name):
        if cluster_pts is not None and len(cluster_pts.get(sub_name, ())) > 0:
            return cluster_pts[sub_name]
        pts = [(x, y) for (img, x, y) in shots_by_submodel[sub_name] if len(img_owners.get(img, ())) == 1]
        if pts:
            return np.asarray(pts, dtype=np.float64)
        all_xy = np.asarray([(x, y) for (_, x, y) in shots_by_submodel[sub_name]], dtype=np.float64)
        return np.mean(all_xy, axis=0, keepdims=True)

    self_pts = _symmetric_generator_xy(cur_name)
    other_chunks = [_symmetric_generator_xy(name) for name in sorted(shots_by_submodel) if name != cur_name]
    if not other_chunks or len(self_pts) == 0:
        return None
    other_pts = np.vstack(other_chunks)

    from scipy.spatial import cKDTree
    self_tree = cKDTree(self_pts)
    other_tree = cKDTree(other_pts)
    clip_margin = _get_env_signed_float("ODM_3D_TILES_SPLIT_CLIP_MARGIN", 0.0)
    sibling_cov = _load_sibling_bounds_coverage(submodels_dir, cur_name, lat0, lon0, alt0)

    log.INFO(
        "Split Voronoi mesh clipping enabled for %s: %d self core shots vs %d sibling core shots (margin=%.2fm, bounds_guard=%s)"
        % (cur_name, len(self_pts), len(other_pts), clip_margin, "on" if sibling_cov is not None else "off")
    )

    def _eval(xy):
        d_other, _ = other_tree.query(xy)
        d_self, _ = self_tree.query(xy)
        scores = (d_other - d_self) + clip_margin
        if sibling_cov is not None:
            cov_mask = np.asarray(shapely.contains_xy(sibling_cov, xy[:, 0], xy[:, 1]), dtype=bool)
        else:
            cov_mask = np.ones(len(xy), dtype=bool)
        return scores, cov_mask

    return _eval


def _parse_face_vertex(token, nv, nvt, nvn):
    parts = token.split("/")
    vi = int(parts[0])
    vi = (nv + vi) if vi < 0 else (vi - 1)
    vti = -1
    if len(parts) > 1 and parts[1]:
        raw_vt = int(parts[1])
        vti = (nvt + raw_vt) if raw_vt < 0 else (raw_vt - 1)
    vni = -1
    if len(parts) > 2 and parts[2]:
        raw_vn = int(parts[2])
        vni = (nvn + raw_vn) if raw_vn < 0 else (raw_vn - 1)
    return vi, vti, vni


def _format_face_vertex(vi, vti, vni):
    if vti >= 0 and vni >= 0:
        return "%d/%d/%d" % (vi + 1, vti + 1, vni + 1)
    if vti >= 0:
        return "%d/%d" % (vi + 1, vti + 1)
    if vni >= 0:
        return "%d//%d" % (vi + 1, vni + 1)
    return "%d" % (vi + 1)


def _load_obj_arrays_pass1(input_obj):
    """Stream OBJ vertices/texcoords/normals into compact typed arrays."""
    v_buf = array.array("d")
    vt_buf = array.array("d")
    vn_buf = array.array("d")

    with open(input_obj, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            if line.startswith("v "):
                parts = line.split()
                v_buf.extend((float(parts[1]), float(parts[2]), float(parts[3])))
            elif line.startswith("vt "):
                parts = line.split()
                vt_buf.extend((float(parts[1]), float(parts[2])))
            elif line.startswith("vn "):
                parts = line.split()
                vn_buf.extend((float(parts[1]), float(parts[2]), float(parts[3])))

    v_arr = np.frombuffer(v_buf, dtype=np.float64).reshape(-1, 3).copy()
    vt_arr = np.frombuffer(vt_buf, dtype=np.float64).reshape(-1, 2).copy() if len(vt_buf) else np.empty((0, 2), dtype=np.float64)
    vn_arr = np.frombuffer(vn_buf, dtype=np.float64).reshape(-1, 3).copy() if len(vn_buf) else np.empty((0, 3), dtype=np.float64)
    return v_arr, vt_arr, vn_arr


def _rewrite_and_clip_obj(input_obj, output_obj, utm_to_enu, clip_eval_fn):
    """
    Two-pass streaming OBJ transformer/clipper with compact NumPy arrays:
      - Pass 1 loads v/vt/vn into packed buffers and transforms UTM -> unified ENU.
      - Pass 2A streams faces without storing them in RAM, marking used indices and
        interpolating only seam-crossing boundary corners.
      - Pass 2B writes compacted vertices and streams remapped faces directly to output_obj.
    """
    if clip_eval_fn is None and utm_to_enu is None:
        return False, None

    v_raw, vt_arr, vn_raw = _load_obj_arrays_pass1(input_obj)
    n_orig_v = len(v_raw)
    if n_orig_v == 0:
        return False, None

    v_enu = utm_to_enu.transform_points(v_raw) if utm_to_enu is not None else v_raw
    if len(vn_raw) > 0 and utm_to_enu is not None:
        R_loc = utm_to_enu.local_normal_rotation(np.mean(v_raw, axis=0))
        vn_enu = vn_raw @ R_loc.T
        norms = np.linalg.norm(vn_enu, axis=1, keepdims=True)
        vn_enu = np.divide(vn_enu, np.where(norms > 1e-12, norms, 1.0))
    else:
        vn_enu = vn_raw
    del v_raw, vn_raw

    # Fast streaming path when no split clipping is requested
    if clip_eval_fn is None:
        vi = 0
        vni = 0
        with open(input_obj, "r", encoding="utf-8", errors="replace") as fin, \
                open(output_obj, "w", encoding="utf-8") as fout:
            for line in fin:
                if line.startswith("v "):
                    x, y, z = v_enu[vi]
                    fout.write("v %.6f %.6f %.6f\n" % (x, y, z))
                    vi += 1
                elif line.startswith("vn ") and len(vn_enu) > 0:
                    nx, ny, nz = vn_enu[vni]
                    fout.write("vn %.6f %.6f %.6f\n" % (nx, ny, nz))
                    vni += 1
                else:
                    fout.write(line)

        extent = max(
            float(np.max(v_enu[:, 0]) - np.min(v_enu[:, 0])),
            float(np.max(v_enu[:, 1]) - np.min(v_enu[:, 1])),
        )
        return True, extent

    scores, cov_mask = clip_eval_fn(v_enu[:, :2])
    n_orig_vt = len(vt_arr)
    n_orig_vn = len(vn_enu)

    used_v = np.zeros(n_orig_v, dtype=bool)
    used_vt = np.zeros(n_orig_vt, dtype=bool)
    used_vn = np.zeros(n_orig_vn, dtype=bool)

    new_v_buf = array.array("d")
    new_vt_buf = array.array("d")
    new_vn_buf = array.array("d")
    edge_cache = {}

    kept_orig_tris = 0
    outside_cov_tris = 0
    clipped_tris = 0
    dropped_tris = 0

    def _mark_orig(c):
        used_v[c[0]] = True
        if c[1] >= 0:
            used_vt[c[1]] = True
        if c[2] >= 0:
            used_vn[c[2]] = True

    def _interp_corner(c_in, c_out, s_in, s_out):
        denom = s_in - s_out
        if abs(denom) < 1e-12:
            _mark_orig(c_in)
            return c_in
        t = max(0.0, min(1.0, float(s_in / denom)))
        if t <= 1e-9:
            _mark_orig(c_in)
            return c_in
        if t >= 1.0 - 1e-9:
            _mark_orig(c_out)
            return c_out

        a, b = (c_in, c_out) if c_in[0] <= c_out[0] else (c_out, c_in)
        key = (a[0], a[1], a[2], b[0], b[1], b[2])
        cached = edge_cache.get(key)
        if cached is not None:
            return cached

        va = v_enu[c_in[0]]
        vb = v_enu[c_out[0]]
        new_vi = n_orig_v + (len(new_v_buf) // 3)
        new_v_buf.extend((
            float(va[0] + t * (vb[0] - va[0])),
            float(va[1] + t * (vb[1] - va[1])),
            float(va[2] + t * (vb[2] - va[2])),
        ))

        new_vti = -1
        if c_in[1] >= 0 and c_out[1] >= 0:
            ta = vt_arr[c_in[1]]
            tb = vt_arr[c_out[1]]
            new_vti = n_orig_vt + (len(new_vt_buf) // 2)
            new_vt_buf.extend((
                float(ta[0] + t * (tb[0] - ta[0])),
                float(ta[1] + t * (tb[1] - ta[1])),
            ))

        new_vni = -1
        if c_in[2] >= 0 and c_out[2] >= 0:
            na = vn_enu[c_in[2]]
            nb = vn_enu[c_out[2]]
            nx = float(na[0] + t * (nb[0] - na[0]))
            ny = float(na[1] + t * (nb[1] - na[1]))
            nz = float(na[2] + t * (nb[2] - na[2]))
            nlen = math.sqrt(nx * nx + ny * ny + nz * nz)
            if nlen > 1e-12:
                nx, ny, nz = nx / nlen, ny / nlen, nz / nlen
            new_vni = n_orig_vn + (len(new_vn_buf) // 3)
            new_vn_buf.extend((nx, ny, nz))

        res = (new_vi, new_vti, new_vni)
        edge_cache[key] = res
        return res

    # Pass 2A: stream faces to determine kept vertices and compute boundary intersections
    cur_nv = 0
    cur_nvt = 0
    cur_nvn = 0
    with open(input_obj, "r", encoding="utf-8", errors="replace") as fin:
        for line in fin:
            if line.startswith("v "):
                cur_nv += 1
            elif line.startswith("vt "):
                cur_nvt += 1
            elif line.startswith("vn "):
                cur_nvn += 1
            elif line.startswith("f "):
                tokens = line.split()[1:]
                if len(tokens) < 3:
                    continue
                poly = [_parse_face_vertex(tok, cur_nv, cur_nvt, cur_nvn) for tok in tokens]
                p0 = poly[0]
                for k in range(1, len(poly) - 1):
                    c0, c1, c2 = p0, poly[k], poly[k + 1]
                    if not (cov_mask[c0[0]] and cov_mask[c1[0]] and cov_mask[c2[0]]):
                        _mark_orig(c0)
                        _mark_orig(c1)
                        _mark_orig(c2)
                        outside_cov_tris += 1
                        continue
                    s0, s1, s2 = float(scores[c0[0]]), float(scores[c1[0]]), float(scores[c2[0]])
                    in0, in1, in2 = s0 >= 0.0, s1 >= 0.0, s2 >= 0.0
                    if in0 and in1 and in2:
                        _mark_orig(c0)
                        _mark_orig(c1)
                        _mark_orig(c2)
                        kept_orig_tris += 1
                    elif not in0 and not in1 and not in2:
                        dropped_tris += 1
                    else:
                        tri_poly = [(c0, s0, in0), (c1, s1, in1), (c2, s2, in2)]
                        clipped_poly = []
                        for idx in range(3):
                            ca, sa, ina = tri_poly[idx]
                            cb, sb, inb = tri_poly[(idx + 1) % 3]
                            if ina:
                                _mark_orig(ca)
                                clipped_poly.append(ca)
                            if ina != inb:
                                clipped_poly.append(_interp_corner(ca, cb, sa, sb))
                        for m in range(1, len(clipped_poly) - 1):
                            ta, tb, tc = clipped_poly[0], clipped_poly[m], clipped_poly[m + 1]
                            if ta[0] != tb[0] and tb[0] != tc[0] and ta[0] != tc[0]:
                                clipped_tris += 1

    total_out_tris = outside_cov_tris + kept_orig_tris + clipped_tris
    log.INFO(
        "Split Voronoi clip result: kept=%d, outside_sibling_guard=%d, clipped_emitted=%d, dropped=%d (orig_verts=%d)"
        % (kept_orig_tris, outside_cov_tris, clipped_tris, dropped_tris, n_orig_v)
    )

    if total_out_tris == 0:
        log.WARNING("Split Voronoi clip dropped all triangles; falling back to unclipped ENU OBJ")
        return _rewrite_and_clip_obj(input_obj, output_obj, utm_to_enu, None)

    kept_v_count = int(np.count_nonzero(used_v))
    kept_vt_count = int(np.count_nonzero(used_vt))
    kept_vn_count = int(np.count_nonzero(used_vn))

    v_remap = np.full(n_orig_v, -1, dtype=np.int32)
    v_remap[used_v] = np.arange(kept_v_count, dtype=np.int32)
    vt_remap = np.full(n_orig_vt, -1, dtype=np.int32)
    vt_remap[used_vt] = np.arange(kept_vt_count, dtype=np.int32)
    vn_remap = np.full(n_orig_vn, -1, dtype=np.int32)
    vn_remap[used_vn] = np.arange(kept_vn_count, dtype=np.int32)

    def _remap_corner(c):
        vi, vti, vni = c
        nvi = int(v_remap[vi]) if vi < n_orig_v else (kept_v_count + (vi - n_orig_v))
        if vti < 0:
            nvti = -1
        elif vti < n_orig_vt:
            nvti = int(vt_remap[vti])
        else:
            nvti = kept_vt_count + (vti - n_orig_vt)
        if vni < 0:
            nvni = -1
        elif vni < n_orig_vn:
            nvni = int(vn_remap[vni])
        else:
            nvni = kept_vn_count + (vni - n_orig_vn)
        return nvi, nvti, nvni

    kept_v_arr = v_enu[used_v]
    new_v_arr = np.frombuffer(new_v_buf, dtype=np.float64).reshape(-1, 3) if len(new_v_buf) else np.empty((0, 3), dtype=np.float64)
    all_out_v = np.vstack((kept_v_arr, new_v_arr)) if len(new_v_arr) else kept_v_arr
    extent = max(
        float(np.max(all_out_v[:, 0]) - np.min(all_out_v[:, 0])),
        float(np.max(all_out_v[:, 1]) - np.min(all_out_v[:, 1])),
    )

    # Pass 2B: write compacted vertices and stream remapped faces directly to output_obj
    with open(output_obj, "w", encoding="utf-8") as fout:
        for row in kept_v_arr:
            fout.write("v %.6f %.6f %.6f\n" % (row[0], row[1], row[2]))
        for row in new_v_arr:
            fout.write("v %.6f %.6f %.6f\n" % (row[0], row[1], row[2]))

        if n_orig_vt > 0:
            for row in vt_arr[used_vt]:
                fout.write("vt %.6f %.6f\n" % (row[0], row[1]))
        if len(new_vt_buf):
            new_vt_arr = np.frombuffer(new_vt_buf, dtype=np.float64).reshape(-1, 2)
            for row in new_vt_arr:
                fout.write("vt %.6f %.6f\n" % (row[0], row[1]))

        if n_orig_vn > 0:
            for row in vn_enu[used_vn]:
                fout.write("vn %.6f %.6f %.6f\n" % (row[0], row[1], row[2]))
        if len(new_vn_buf):
            new_vn_arr = np.frombuffer(new_vn_buf, dtype=np.float64).reshape(-1, 3)
            for row in new_vn_arr:
                fout.write("vn %.6f %.6f %.6f\n" % (row[0], row[1], row[2]))

        cur_nv = 0
        cur_nvt = 0
        cur_nvn = 0
        with open(input_obj, "r", encoding="utf-8", errors="replace") as fin:
            for line in fin:
                if line.startswith("v "):
                    cur_nv += 1
                elif line.startswith("vt "):
                    cur_nvt += 1
                elif line.startswith("vn "):
                    cur_nvn += 1
                elif line.startswith(("mtllib ", "usemtl ", "o ", "g ", "s ")):
                    fout.write(line if line.endswith("\n") else (line + "\n"))
                elif line.startswith("f "):
                    tokens = line.split()[1:]
                    if len(tokens) < 3:
                        continue
                    poly = [_parse_face_vertex(tok, cur_nv, cur_nvt, cur_nvn) for tok in tokens]
                    p0 = poly[0]
                    for k in range(1, len(poly) - 1):
                        c0, c1, c2 = p0, poly[k], poly[k + 1]
                        if not (cov_mask[c0[0]] and cov_mask[c1[0]] and cov_mask[c2[0]]):
                            r0, r1, r2 = _remap_corner(c0), _remap_corner(c1), _remap_corner(c2)
                            fout.write("f %s %s %s\n" % (_format_face_vertex(*r0), _format_face_vertex(*r1), _format_face_vertex(*r2)))
                            continue
                        s0, s1, s2 = float(scores[c0[0]]), float(scores[c1[0]]), float(scores[c2[0]])
                        in0, in1, in2 = s0 >= 0.0, s1 >= 0.0, s2 >= 0.0
                        if in0 and in1 and in2:
                            r0, r1, r2 = _remap_corner(c0), _remap_corner(c1), _remap_corner(c2)
                            fout.write("f %s %s %s\n" % (_format_face_vertex(*r0), _format_face_vertex(*r1), _format_face_vertex(*r2)))
                        elif in0 or in1 or in2:
                            tri_poly = [(c0, s0, in0), (c1, s1, in1), (c2, s2, in2)]
                            clipped_poly = []
                            for idx in range(3):
                                ca, sa, ina = tri_poly[idx]
                                cb, sb, inb = tri_poly[(idx + 1) % 3]
                                if ina:
                                    clipped_poly.append(ca)
                                if ina != inb:
                                    clipped_poly.append(_interp_corner(ca, cb, sa, sb))
                            for m in range(1, len(clipped_poly) - 1):
                                ta, tb, tc = clipped_poly[0], clipped_poly[m], clipped_poly[m + 1]
                                if ta[0] != tb[0] and tb[0] != tc[0] and ta[0] != tc[0]:
                                    r0, r1, r2 = _remap_corner(ta), _remap_corner(tb), _remap_corner(tc)
                                    fout.write("f %s %s %s\n" % (_format_face_vertex(*r0), _format_face_vertex(*r1), _format_face_vertex(*r2)))

    return True, extent


def _utm_crs_for_lon_lat(lon, lat):
    from pyproj import CRS
    zone = int((lon + 180.0) // 6.0) + 1
    zone = max(1, min(60, zone))
    epsg = (32600 if lat >= 0 else 32700) + zone
    return CRS.from_epsg(epsg)


def _resolve_tiles_opts(args):
    if args is None:
        return {}
    opts = {}
    leaf = getattr(args, "3d_tiles_leaf", None)
    if leaf is not None:
        try:
            v = float(leaf)
            if math.isfinite(v) and v > 0:
                opts["leaf"] = max(4.0, v)
        except (TypeError, ValueError):
            pass
    max_finest = getattr(args, "3d_tiles_max_finest", None)
    if max_finest is not None:
        try:
            opts["max_finest"] = max(1, min(10, int(max_finest)))
        except (TypeError, ValueError):
            pass
    max_tex = getattr(args, "3d_tiles_max_texture_size", None)
    if max_tex is not None:
        try:
            opts["max_texture_size"] = max(256, min(8192, int(max_tex)))
        except (TypeError, ValueError):
            pass
    return opts


def _tiling_from_max_dim(max_dim, tiles_opts=None):
    opts = tiles_opts or {}
    leaf_floor = opts.get("leaf")
    if leaf_floor is None:
        leaf_floor = _get_env_float("ODM_3D_TILES_LEAF", 32.0)
    leaf_floor = max(4.0, float(leaf_floor))

    max_finest = opts.get("max_finest")
    if max_finest is None:
        max_finest = _get_env_int("ODM_3D_TILES_MAX_FINEST", 8, minimum=1, maximum=10)
    max_finest = max(1, min(10, int(max_finest)))

    if not math.isfinite(max_dim) or max_dim <= 0:
        return 0, 3, 0.0

    # Cap leaf floor against 2^max_finest grid so large scenes can genuinely reach 8+ layers.
    max_grid = float(1 << max_finest)
    leaf = max(leaf_floor, max_dim / max_grid)
    if max_dim <= leaf:
        finest_raw = 0
    else:
        finest_raw = math.ceil(math.log2(max_dim / leaf) - 1e-9)
    finest = min(max(0, finest_raw), max_finest)
    lods = max(1, min(6, finest))
    divisions = max(0, finest - (lods - 1))

    log.INFO(
        "3D Tiles adaptive octree: max_dim=%.2fm, leaf=%.2fm (floor=%.1fm), finest=%d (cap=%d), divisions=%d, lods=%d"
        % (max_dim, leaf, leaf_floor, finest, max_finest, divisions, lods)
    )
    return divisions, lods, max_dim


def _compute_adaptive_tiling(model_bounds_file, override_max_dim=None, tiles_opts=None):
    if override_max_dim is not None and math.isfinite(override_max_dim) and override_max_dim > 0:
        return _tiling_from_max_dim(override_max_dim, tiles_opts=tiles_opts)

    if model_bounds_file is None or not os.path.isfile(model_bounds_file):
        log.WARNING("Bounds file missing (%s); fallback to lods=3, divisions=0" % model_bounds_file)
        return 0, 3, 0.0

    try:
        with fiona.open(model_bounds_file, "r") as f:
            if len(f) != 1:
                log.WARNING("Invalid boundary feature count (%s) in %s; fallback to lods=3, divisions=0" % (len(f), model_bounds_file))
                return 0, 3, 0.0

            poly = shape(f[1]["geometry"])
            if poly.is_empty:
                log.WARNING("Empty boundary geometry in %s; fallback to lods=3, divisions=0" % model_bounds_file)
                return 0, 3, 0.0

            if f.crs:
                from pyproj import CRS, Transformer
                src_crs = CRS.from_user_input(f.crs)
                if src_crs.is_geographic:
                    centroid = poly.centroid
                    utm_crs = _utm_crs_for_lon_lat(centroid.x, centroid.y)
                    transformer = Transformer.from_crs(src_crs, utm_crs, always_xy=True)
                    poly = shapely_transform(transformer.transform, poly)

            minx, miny, maxx, maxy = poly.bounds
            max_dim = max(maxx - minx, maxy - miny)
            if not math.isfinite(max_dim) or max_dim <= 0:
                log.WARNING("Non-positive bounds extent (%.4f) in %s; fallback to lods=3, divisions=0" % (max_dim, model_bounds_file))
                return 0, 3, 0.0
            return _tiling_from_max_dim(max_dim, tiles_opts=tiles_opts)
    except Exception as e:
        log.WARNING("Cannot parse bounds %s (%s); fallback to lods=3, divisions=0" % (model_bounds_file, str(e)))
        return 0, 3, 0.0


def _ensure_root_geometric_error(tileset_path, max_dim):
    floor_err = max(100.0, max_dim * 0.5) if max_dim and max_dim > 0 else 100.0
    try:
        with open(tileset_path, "r", encoding="utf-8") as f:
            ts = json.load(f)
        if not isinstance(ts, dict) or not isinstance(ts.get("root"), dict):
            return
        top_err = ts.get("geometricError")
        root_err = ts["root"].get("geometricError")
        top_num = float(top_err) if isinstance(top_err, (int, float)) else 0.0
        root_num = float(root_err) if isinstance(root_err, (int, float)) else 0.0
        new_top = max(top_num, floor_err)
        new_root = max(root_num, floor_err)
        if new_top != top_num or new_root != root_num:
            ts["geometricError"] = new_top
            ts["root"]["geometricError"] = new_root
            with open(tileset_path, "w", encoding="utf-8") as f:
                json.dump(ts, f, indent=2)
            log.INFO(
                "Raised root geometricError floor: top %.2f->%.2f, root %.2f->%.2f (max_dim=%.2fm)"
                % (top_num, new_top, root_num, new_root, max_dim or 0.0)
            )
    except Exception as e:
        log.WARNING("Failed to enforce root geometricError floor on %s: %s" % (tileset_path, e))


def build_textured_model(
    input_obj,
    output_path,
    reference_lla=None,
    model_bounds_file=None,
    rerun=False,
    utm_to_enu=None,
    clip_eval_fn=None,
    tiles_opts=None,
):
    if not os.path.isfile(input_obj):
        log.WARNING("No input OBJ file to process")
        return

    if rerun and io.dir_exists(output_path):
        log.WARNING("Removing previous 3D tiles directory: %s" % output_path)
        shutil.rmtree(output_path)

    log.INFO("Generating OGC 3D Tiles textured model")
    lat = lon = alt = 0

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
            log.WARNING("Cannot read %s: %s" % (reference_lla, str(e)))

    tmp_obj = None
    effective_obj = input_obj
    override_max_dim = None

    if utm_to_enu is not None or clip_eval_fn is not None:
        tmp_obj = os.path.join(os.path.dirname(input_obj), "_obj2tiles_enu_tmp.obj")
        wrote, extent = _rewrite_and_clip_obj(input_obj, tmp_obj, utm_to_enu, clip_eval_fn)
        if wrote:
            effective_obj = tmp_obj
            if clip_eval_fn is not None:
                override_max_dim = extent
        else:
            tmp_obj = None

    try:
        divisions, lods, max_dim = _compute_adaptive_tiling(
            model_bounds_file, override_max_dim=override_max_dim, tiles_opts=tiles_opts
        )

        container_fmt = os.environ.get("ODM_3D_TILES_FORMAT", "glb").strip().lower()
        container_flag = "--b3dm" if container_fmt == "b3dm" else "--glb"
        texture_format = os.environ.get("ODM_3D_TILES_TEXTURE_FORMAT", "Ktx2").strip() or "Ktx2"
        max_texture_size = (tiles_opts or {}).get("max_texture_size")
        if max_texture_size is None:
            max_texture_size = _get_env_int("ODM_3D_TILES_MAX_TEXTURE_SIZE", 2048, minimum=256, maximum=8192)
        else:
            max_texture_size = max(256, min(8192, int(max_texture_size)))
        lod_texture_scale = _get_env_float("ODM_3D_TILES_LOD_TEXTURE_SCALE", 0.5)
        single_material_raw = os.environ.get("ODM_3D_TILES_SINGLE_MATERIAL", "1").strip().lower()
        use_single_material = single_material_raw not in ("0", "false", "no", "off")
        ktx2_threads = _get_env_int("ODM_3D_TILES_KTX2_THREADS", 12, minimum=1, maximum=32)

        cmd_parts = [
            'Obj2Tiles "{input}" "{output}"'.format(input=effective_obj, output=output_path),
            '--octree',
            container_flag,
            '--texture-format {fmt}'.format(fmt=texture_format),
            '--max-texture-size {sz}'.format(sz=max_texture_size),
        ]
        if use_single_material:
            cmd_parts.append('--single-material-per-part')
        cmd_parts.append('--lod-texture-scale {scale}'.format(scale=lod_texture_scale))
        if texture_format.lower() == 'ktx2':
            cmd_parts.append('--ktx2-threads {threads}'.format(threads=ktx2_threads))
        cmd_parts.extend([
            '--divisions {divisions}'.format(divisions=divisions),
            '--lods {lods}'.format(lods=lods),
            '--progress',
            '-t --lat {lat} --lon {lon} --alt {alt}'.format(lat=lat, lon=lon, alt=alt),
        ])
        cmd = ' '.join(cmd_parts)

        try:
            system.run(cmd)
        except Exception as e:
            log.ERROR("Obj2Tiles failed: %s" % str(e))
            raise
    finally:
        if tmp_obj and os.path.isfile(tmp_obj):
            try:
                os.remove(tmp_obj)
            except OSError:
                pass

    tileset_path = os.path.join(output_path, "tileset.json")
    if not os.path.isfile(tileset_path):
        msg = "Obj2Tiles did not generate tileset.json at %s" % tileset_path
        log.ERROR(msg)
        raise RuntimeError(msg)

    _ensure_root_geometric_error(tileset_path, max_dim)


def build_pointcloud(input_pointcloud, output_path, max_concurrency, rerun=False):
    if not os.path.isfile(input_pointcloud):
        log.WARNING("No input point cloud file to process")
        return

    if rerun and io.dir_exists(output_path):
        log.WARNING("Removing previous 3D tiles directory: %s" % output_path)
        shutil.rmtree(output_path)

    log.INFO("Generating OGC 3D Tiles point cloud")

    try:
        if not os.path.isdir(output_path):
            os.mkdir(output_path)

        tmpdir = os.path.join(output_path, "tmp")
        entwine_output = os.path.join(output_path, "entwine")

        build_entwine([input_pointcloud], tmpdir, entwine_output, max_concurrency, "EPSG:4978")

        kwargs = {
            'input': entwine_output,
            'output': output_path,
        }
        system.run('entwine convert -i "{input}" -o "{output}"'.format(**kwargs))

        for d in [tmpdir, entwine_output]:
            if os.path.isdir(d):
                shutil.rmtree(d)
    except Exception as e:
        log.WARNING("Cannot build 3D tiles point cloud: %s" % str(e))


def _build_model_for_tree(tree, rerun=False, tiles_opts=None):
    tiles_output_path = tree.ogc_tiles
    model_output_path = os.path.join(tiles_output_path, "model")

    if not os.path.isdir(tiles_output_path):
        os.mkdir(tiles_output_path)

    if os.path.isdir(model_output_path) and not rerun:
        log.WARNING("OGC 3D Tiles model %s already generated" % model_output_path)
        return

    reference_lla, is_unified_ref = _reference_lla_for_tree(tree)
    model_bounds_file = os.path.join(tree.odm_georeferencing, 'odm_georeferenced_model.bounds.gpkg')

    input_obj = os.path.join(tree.odm_texturing, tree.odm_textured_model_obj)
    if not os.path.isfile(input_obj):
        input_obj = os.path.join(tree.odm_25dtexturing, tree.odm_textured_model_obj)

    if not os.path.isfile(input_obj):
        return

    utm_to_enu = None
    clip_eval_fn = None
    if isinstance(reference_lla, dict):
        lat0 = reference_lla.get("latitude", 0.0)
        lon0 = reference_lla.get("longitude", 0.0)
        alt0 = reference_lla.get("altitude", 0.0)
        if _get_env_bool("ODM_3D_TILES_UTM_TO_ENU", True):
            utm_to_enu = _create_utm_to_enu_transformer(tree, lat0, lon0, alt0)

        if _is_split_submodel(tree) and is_unified_ref and utm_to_enu is None:
            log.WARNING(
                "Split submodel %s lacks UTM coords/proj transform; reverting to per-submodel reference_lla to avoid collapsing onto project origin"
                % os.path.basename(tree.root_path)
            )
            reference_lla = _per_model_reference_lla(tree)
        else:
            clip_eval_fn = _create_split_clipper(tree, lat0, lon0, alt0)

    build_textured_model(
        input_obj,
        model_output_path,
        reference_lla,
        model_bounds_file,
        rerun,
        utm_to_enu=utm_to_enu,
        clip_eval_fn=clip_eval_fn,
        tiles_opts=tiles_opts,
    )


def build_3dtiles(args, tree, reconstruction, rerun=False):
    tiles_output_path = tree.ogc_tiles
    pointcloud_output_path = os.path.join(tiles_output_path, "pointcloud")
    tiles_opts = _resolve_tiles_opts(args)

    if rerun and os.path.exists(tiles_output_path):
        shutil.rmtree(tiles_output_path)

    if not os.path.isdir(tiles_output_path):
        os.mkdir(tiles_output_path)

    # Inside split submodel subprocess: defer 3D Tiles model build until all submodels finish
    # so every sibling submodel's bounds.gpkg and topocentric reconstruction are ready.
    if _is_split_submodel(tree) and _get_env_bool("ODM_DEFER_SUBMODEL_3DTILES", False):
        log.INFO(
            "Deferring 3D Tiles textured model for %s until all split submodels complete"
            % os.path.basename(tree.root_path)
        )
    elif not _is_split_submodel(tree) and os.path.isdir(tree.submodels_path):
        sub_entries = sorted(
            d for d in os.listdir(tree.submodels_path)
            if d.startswith("submodel_") and os.path.isdir(os.path.join(tree.submodels_path, d))
        )
        if sub_entries:
            log.INFO("Building aligned & clipped 3D Tiles models for %d split submodels" % len(sub_entries))
            for sub_name in sub_entries:
                sub_dir = os.path.join(tree.submodels_path, sub_name)
                sub_tree = types.ODM_Tree(sub_dir)
                _build_model_for_tree(sub_tree, rerun=rerun, tiles_opts=tiles_opts)
        else:
            _build_model_for_tree(tree, rerun=rerun, tiles_opts=tiles_opts)
    else:
        _build_model_for_tree(tree, rerun=rerun, tiles_opts=tiles_opts)

    # Point cloud
    if not os.path.isdir(pointcloud_output_path) or rerun:
        build_pointcloud(tree.odm_georeferencing_model_laz, pointcloud_output_path, args.max_concurrency, rerun)
    else:
        log.WARNING("OGC 3D Tiles model %s already generated" % pointcloud_output_path)
