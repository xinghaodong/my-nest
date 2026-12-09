<!-- 用途：作为第二条评论补到 https://github.com/OpenDroneMap/ODM/issues/2091 -->

**Root cause found (source-level) — one-line bug in the `ODM` branch of the entwine fork**

gdb (`catch throw`, first exception) stops in `entwine::cesium::Tileset::Tileset(const json&)`, called from `Convert::run()`.

In [entwine/formats/cesium/tileset.cpp:22](https://github.com/OpenDroneMap/entwine/blob/ODM/entwine/formats/cesium/tileset.cpp#L22):

```cpp
: m_endpoints(Endpoints( std::make_shared<arbiter::Arbiter>(config), ...
```

But `arbiter::Arbiter` only has a string constructor (`entwine/third/arbiter/arbiter.hpp:5264`):

```cpp
Arbiter(std::string stringifiedJson);
```

Passing the nlohmann `json` object triggers its implicit `operator std::string()` → `get<std::string>()` on an object → `json.exception.type_error.302: type must be string, but is object`, thrown in the very first initializer **before any file or argument is consulted** — which is why every input (even a nonexistent path), every `srs` shape and every option combination fails identically.

Fix (same pattern as `config::getArbiter()` in `entwine/util/config.cpp:73`):

```cpp
- std::make_shared<arbiter::Arbiter>(config)
+ std::make_shared<arbiter::Arbiter>(config.value("arbiter", json()).dump())
```

So `entwine convert` in ODM 3.6.x has presumably never worked since the fork added it back in Aug 2025.

**Verified**: I applied the one-line change to the `ODM` branch and built it (PDAL from the ODM image, ~1 min on 18 cores). `entwine convert` now completes and produces a valid `tileset.json` + `*.pnts` (~5.6 MB, 330k points) on both a self-built EPT and a real ODM-generated one; a nonexistent input now reports `Could not read file .../ept.json` as expected. The unrelated `free(): double free` at exit remains.

`OpenDroneMap/entwine` has Issues disabled, but I can open a PR on the `ODM` branch with this one-line fix (and, if wanted, a follow-up ODM PR bumping the SuperBuild pin / adding a regression test that just runs `entwine convert` on a tiny EPT).

Note this does not explain the separate `free(): double free` at process exit (`entwine --version` shows it too), which is probably unrelated.
