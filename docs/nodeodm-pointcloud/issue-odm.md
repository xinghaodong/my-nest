<!-- 用途：作为评论发到 https://github.com/OpenDroneMap/ODM/issues/2091 （该 issue 已存在，勿重复开新 issue） -->

**Independent confirmation on ODM 3.6.2 — and a correction on the root cause**

Reproduced with `opendronemap/nodeodm` (ODM 3.6.2, entwine 3.1.0 from the `ODM` branch pin `0cf9574`, PDAL 2.9.0). Agree the point cloud tileset is missing and the model tiles are fine.

However, the `srs` shape does not seem to be the trigger:

1. A **fresh EPT built by the same entwine binary** fails identically:

```bash
entwine build --threads 4 --tmp /tmp/etmp -i odm_georeferenced_model.laz -o /tmp/ept -r EPSG:4978
# -> succeeds, "Wrote 386,022 points."

entwine convert -i /tmp/ept -o /tmp/pc
# -> json.exception.type_error.302: type must be string, but is object
#    free(): double free detected in tcache 2
#    Aborted (core dumped)
```

2. Rewriting `ept.json` `srs` to the string `"EPSG:4978"` — or to the old object form `{"authority":"EPSG","horizontal":"4978","vertical":""}` — still produces the same error.

3. Even a **nonexistent input path** produces the same `type_error.302`:

```bash
entwine convert -i /tmp/definitely_not_exist -o /tmp/pc
```

So the failure happens while assembling the Tileset/config (i.e. in the `convert` app itself), before any EPT data is read. Also note `entwine --version` prints `free(): double free detected in tcache 2`, so this build has heap issues on exit as well.

Status: `OpenDroneMap/entwine` `ODM` branch has not been pushed since 2025-08-20 (the very commit ODM pins), and ODM master still calls `entwine convert` in `opendm/ogctiles.py::build_pointcloud()`, so 3.6.2 is affected with no upstream fix yet.

**Verified workaround** (330k points -> 5.8 MB pnts, a few seconds, loads directly in Cesium):

```bash
pip3 install "py3dtiles[las]" lazrs
py3dtiles convert odm_georeferenced_model.laz \
  --out 3d_tiles/pointcloud \
  --srs_out 4978 \
  --color_scale 256 \
  --overwrite
```

Could replace the single `entwine convert` call in `build_pointcloud()` with this. Happy to submit a PR for `build_pointcloud` (repro script and a draft patch are available).

(Note: `OpenDroneMap/entwine` has GitHub Issues disabled, so the `convert` crash can't be filed there directly — reporting here as the consuming project.)
