<!--
用途说明（2026-12-08 更新）：该仓库 Issues 已关闭（has_issues=false），/issues/new 404。
现作为向 OpenDroneMap/entwine（目标分支 ODM）提 PR 的描述使用。
根因已定位：tileset.cpp:22 把 json 对象直接传给只接受 string 的 arbiter::Arbiter。
-->

**Fix `entwine convert` crashing on every invocation (`type_error.302: type must be string, but is object`)**

## Problem

Every `entwine convert` invocation aborts, regardless of input or options:

```
$ entwine convert -i /tmp/ept -o /tmp/pc
Encountered an error: [json.exception.type_error.302] type must be string, but is object
Exiting.
free(): double free detected in tcache 2
Aborted (core dumped)
```

- A fresh EPT built by the same binary fails identically.
- A **nonexistent input path** fails identically, so the crash happens before any EPT data is read.
- This breaks OpenDroneMap 3.6.x point-cloud 3D Tiles output (`opendm/ogctiles.py::build_pointcloud()` calls `entwine convert`).

## Root cause

gdb (`catch throw`) stops in `entwine::cesium::Tileset::Tileset(const json&)`, called from `Convert::run()`.

`entwine/formats/cesium/tileset.cpp:22`:

```cpp
: m_endpoints(Endpoints( std::make_shared<arbiter::Arbiter>(config), ...
```

`arbiter::Arbiter` only has a string constructor (`entwine/third/arbiter/arbiter.hpp:5264`):

```cpp
Arbiter(std::string stringifiedJson);
```

The nlohmann `json` object is implicitly converted to `std::string` (calls `get<std::string>()`), which throws for an object in the first initializer — before input, metadata or options are examined.

## Fix

Follow the existing pattern in `entwine/util/config.cpp::getArbiter()`:

```diff
- std::make_shared<arbiter::Arbiter>(config)
+ std::make_shared<arbiter::Arbiter>(config.value("arbiter", json()).dump())
```

## Test results (verified locally)

Built this branch with PDAL from the ODM 3.6.2 image and the patch applied:

| Case | Result |
| --- | --- |
| Self-built EPT | ✅ `Running... Done.`, `tileset.json` + `*.pnts` (~5.6 MB, 330k points) |
| Real ODM task EPT (`3d_tiles/pointcloud/entwine` from a completed ODM run) | ✅ same |
| Nonexistent input | ✅ clear error `Could not read file .../ept.json` (no longer `type_error.302`) |
| `tileset.json` | valid 3D Tiles 1.0, ECEF bounding box (EPSG:4978) |

## Test plan for CI

1. Build a tiny EPT from bundled test data and run `convert` on it.
2. ODM smoke test: `--3d-tiles` yields `3d_tiles/pointcloud/tileset.json`.

(The `free(): double free` printed on exit is separate — it also appears for `entwine --version` — and is not addressed here.)
