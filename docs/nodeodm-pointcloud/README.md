# NodeODM 点云 3D Tiles 生成失败：调研与修复方案

日期：2026-12-08
环境：opendronemap/nodeodm 镜像（ODM 3.6.2，entwine 3.1.0 fork，PDAL 2.9.0，Python 3.12.3）

## 一、现象

ODM 任务日志：

```
[INFO]    Generating OGC 3D Tiles point cloud
[INFO]    running entwine convert -i ".../3d_tiles/pointcloud/entwine" -o ".../3d_tiles/pointcloud"
[WARNING] Cannot build 3D tiles point cloud: Child returned 134
```

结果：`3d_tiles/pointcloud/` 下只剩半成品 `entwine/`（EPT），没有 `tileset.json + *.pnts`，Cesium 无法加载点云。

手动执行同一命令：

```
$ entwine convert -i /tmp/ept_e -o /tmp/pc_e
Encountered an error: [json.exception.type_error.302] type must be string, but is object
Exiting.
free(): double free detected in tcache 2
Aborted (core dumped)
```

## 二、排查结论（已排除的假设）

| 假设 | 实验 | 结论 |
| --- | --- | --- |
| 内存/shm 不足 | 容器 4GB shm，空闲 15GB | ❌ 无关 |
| ODM 生成的 EPT 数据有问题 | 用同一个 entwine 二进制从 LAZ 现场构建全新 EPT 再 convert | ❌ 全新 EPT 一样崩 |
| `srs` 对象是元凶 | 把 ept.json 的 `srs` 从 `{wkt,wkt2}` 改为字符串 `"EPSG:4978"` | ❌ 仍然报同样的错 |
| 某个具体字段有问题 | 构造只含 ept.json 的目录，逐个删除顶层字段（bounds/boundsConforming/dataType/hierarchyType/points/schema/span/srs/version）后重跑 | ❌ 每次都是同样的错误，说明不是单一字段校验导致，崩溃发生在 Tileset 配置解析/构建阶段 |
| NodeODM / ODM 已被修复 | 检查上游 | ❌ 见下 |

补充：`entwine --version` 本身也会打印 `free(): double free detected`，说明这版 entwine 二进制的退出路径也有堆错误。

## 二点五、已定位的根因（源码级，2026-12-08）

在容器里装了 gdb，异常第一次抛出时的调用栈直接停在：

```
#1  entwine::cesium::Tileset::Tileset(nlohmann::json const&)
#2  entwine::app::Convert::run()
#3  main()
```

对照 fork 源码（`OpenDroneMap/entwine` 分支 `ODM`，commit `0cf9574`），问题在
[`entwine/formats/cesium/tileset.cpp:22`](https://github.com/OpenDroneMap/entwine/blob/ODM/entwine/formats/cesium/tileset.cpp#L22)：

```cpp
Tileset::Tileset(const json& config)
    : m_endpoints(Endpoints( std::make_shared<arbiter::Arbiter>(config),   // ← 这里
                            config::getInput(config).front(), config::getTmp(config)))
```

而 `arbiter::Arbiter` 的构造函数**只接受字符串**：

```cpp
// entwine/third/arbiter/arbiter.hpp:5264
Arbiter(std::string stringifiedJson);
```

把 nlohmann `json` 对象隐式转换为 `std::string` 时，nlohmann 会调用
`get<std::string>()`，对象类型必然抛：

```
type_error.302: type must be string, but is object
```

**这个异常发生在构造函数的第一个初始化项里，任何输入、任何参数、任何 ept.json 都到不了**，
所以之前所有现象（不存在的输入同样报错、三种 srs 形态都失败、换机器无关）全部吻合。
换句话说：ODM fork 在 2025-08 加回来的这个 `convert`，**从合并那天起就没有成功运行过一次**。

正确写法在同仓库 `entwine/util/config.cpp:73` 的 `getArbiter()` 里已有示范：

```cpp
new arbiter::Arbiter(j.value("arbiter", json()).dump())
```

即修复只需一行：

```cpp
- std::make_shared<arbiter::Arbiter>(config)
+ std::make_shared<arbiter::Arbiter>(config.value("arbiter", json()).dump())
```

修复草稿见 `patch-entwine-tileset-arbiter.diff`。因为 ODM 依赖 fork 的固定 commit，
fork 修复后还需要 ODM 更新 SuperBuild 的 pin（或 ODM 用 py3dtiles 兜底）。

### 本地补丁镜像（已构建并切换，2026-12-08）

在上游发版前，本地直接用编译好的库替换镜像内的 `libentwine.so.3.1.0`：

```bash
# 1. 干净容器里替换库（库来自同分支源码 + 补丁，Release 编译）
docker run -d --name nodeodm-fixtest -p 3051:3000 my-nodeodm:latest
docker cp libentwine.so.3.1.0 nodeodm-fixtest:/code/SuperBuild/install/lib/libentwine.so.3.1.0
# 2. 用系统自带的 entwine 程序验证转换
docker exec nodeodm-fixtest entwine convert -i <ept> -o /tmp/pc
# 3. 提交为新镜像
docker stop nodeodm-fixtest
docker commit nodeodm-fixtest my-nodeodm:pointcloud-fix-20261208
```

当前环境已切换到该镜像：`nodeodm-cpu` 运行 `my-nodeodm:pointcloud-fix-20261208`，
旧容器以 `nodeodm-cpu-old` 名字保留用于回退。

切换前的安全动作（否则会重演孤儿清理丢目录）：先用
`POST /task/remove` 清掉"登记存在、目录已缺失"的失败任务条目，再 `docker stop`
让 NodeODM 把干净任务表写回 `tasks.json`，最后用新镜像启动。实测两条历史任务均正常恢复、目录未丢。

回退命令：

```bash
docker stop nodeodm-cpu && docker rename nodeodm-cpu nodeodm-cpu-patched
docker rename nodeodm-cpu-old nodeodm-cpu && docker start nodeodm-cpu
```

### 补丁编译验证（2026-12-08 实测通过 ✅）

在 nodeodm 容器内安装 cmake/g++，下载 `ODM` 分支源码，打上该一行补丁并编译：

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DWITH_TESTS=OFF \
  -DWITH_ZSTD=OFF -DWITH_CURL=OFF -DWITH_OPENSSL=OFF \
  -DCMAKE_PREFIX_PATH=/code/SuperBuild/install
cmake --build build -j18    # 约 1 分钟
LD_LIBRARY_PATH=build ./build/app/entwine convert -i <ept> -o <out>
```

结果：

| 测试 | 结果 |
| --- | --- |
| 自建 EPT（/tmp/ept_e） | ✅ `Running... Done.` 产出 `tileset.json + *.pnts`，5.6MB |
| 真实 ODM 任务 EPT（abaeff41 的 `3d_tiles/pointcloud/entwine`） | ✅ 同样成功，5.6MB |
| 不存在的输入路径 | ✅ 报正常错误 `Could not read file .../ept.json`（不再是 type_error） |
| tileset.json 结构 | ✅ 标准 3D Tiles 1.0，ECEF 包围盒（EPSG:4978） |

注意：退出时的 `free(): double free` 仍会出现（`entwine --version` 也有，独立问题），但不再阻止转换。

## 二点六、为什么上游删掉了 convert，fork 为什么又出 bug

- entwine 本身不"生成点云"。点云是 ODM（OpenSfM + OpenMVS）从照片重建出来的；entwine 负责把点云组织成 EPT，`convert` 只是把 EPT 转成 Cesium 的 pnts 瓦片。
- 上游 2.2.0（2021）发布说明原文：`entwine convert` has been removed **"in favor of ept-tools"**，理由是 ept-tools 可以把 EPT 转 3D Tiles "on the fly as a server" 或 "in a serverless (e.g. AWS Lambda) environment"。维护者后来在 issue #309 里也建议不要在磁盘上转 3D Tiles，改用 viewer.copc.io 在线浏览，或 ept-tools / 老版本 entwine。
- ODM 不愿意用 ept-tools：fork PR #1 给出两条理由——ept-tools 自 2024-05-06 起被标记 deprecated，且带 Node 依赖。于是 ODM 在 fork 的 `ODM` 分支里把 `convert` 移植回来。
- 移植时引入了回归：上游最后一个带 convert 的版本 2.1.0 中，构造函数写的是正确的 `m_arbiter(config.value("arbiter", json()).dump())`；fork 移植版改成了 `std::make_shared<arbiter::Arbiter>(config)`，把 json 对象直接传给了只接受 string 的构造函数，于是每次调用都抛 type_error.302。
- 因此本次修复本质上是恢复 2.1.0 的原始写法，不是新方案。

## 三、上游状态（截至 2026-12-08）

| 仓库 | 状态 |
| --- | --- |
| [OpenDroneMap/ODM](https://github.com/OpenDroneMap/ODM/releases) | 最新 `v3.6.2`（2026-08-12），`opendm/ogctiles.py` 的 `build_pointcloud()` 仍然调用 `entwine convert`，无 py3dtiles/untwine 兜底 → **未修复** |
| [OpenDroneMap/entwine](https://github.com/OpenDroneMap/entwine)（ODM 专用 fork，`ODM` 分支） | 最后 push 于 2025-08-20，固定 commit `0cf9574`（即 ODM SuperBuild 的 pin，见 `SuperBuild/cmake/External-Entwine.cmake`）。`convert` app 是该分支的 PR #1 加回来的；之后没有针对该问题的提交 → **未修复** |
| [connormanning/entwine](https://github.com/connormanning/entwine)（上游） | 最新 `3.2.1`（2025-10-15）。`convert` 自 2.2.0 起已被移除（改用 ept-tools，且 ept-tools 已标记 deprecated），上游没有 convert 可修 → **无法通过升级上游解决** |

结论：这个 bug 目前只存在于 `OpenDroneMap/entwine` 的 `ODM` 分支（convert app），ODM 最新版也尚未修复。

### 已有 issue 排查结果

| 仓库 | 是否已有同类 issue | 说明 |
| --- | --- | --- |
| OpenDroneMap/ODM | ✅ **#2091（open，2026-10-21）** | 标题即“3D Tiles point cloud generation fails in NodeODM 3.6.2: entwine convert JSON type error…”，现象完全一致。其正文猜测是 `ept.json` 的 `srs` 缺少 `authority/horizontal`；**我们的实验证明这个猜测不对**（srs 三种形态都失败，且不存在的输入路径也报同样错误） |
| OpenDroneMap/entwine | ❌ 无 | 该 fork **已关闭 GitHub Issues**（API `has_issues=false`），`/issues/new` 返回 404；只能发 PR 或在 ODM #2091 中汇报 |
| connormanning/entwine | ❌ 无同类 | #354/#309 只是“3.x 没有 convert 子命令、如何转 3D Tiles”的提问，与崩溃无关 |

**提交策略**：不要重复开 ODM 新 issue —— 去 #2091 下贴评论（内容见 `issue-odm.md`），补充独立复现 + 纠正根因 + 已验证的 py3dtiles 绕行方案。`OpenDroneMap/entwine` 无法开 issue（已关闭），`issue-entwine.md` 仅作为将来提 PR 的描述或在评论中引用；最现实的落地是给 ODM 提 `build_pointcloud()` 的 py3dtiles PR。

## 四、可落地的修复（已在本机容器实测验证）

在容器内（Python 3.12 + venv `/code/venv`）：

```bash
pip3 install "py3dtiles[las]" lazrs
py3dtiles convert <odm_georeferencing_model.laz> \
  --out <3d_tiles/pointcloud 目录> \
  --srs_out 4978 \
  --color_scale 256 \
  --overwrite
```

实测结果（18 张照片、33 万点）：

- 耗时数秒，产出 `tileset.json + points/ + preview.pnts`，约 5.8MB
- 坐标系 EPSG:4978（ECEF），Cesium 可直接 `Cesium3DTileset.fromUrl()` 加载
- `--color_scale 256` 用于修正 ODM 点云 8bit 颜色（否则模型可能全黑）

因此修复有两条路：

1. **在 ODM 仓库修（推荐）**：`opendm/ogctiles.py` 的 `build_pointcloud()` 换成 py3dtiles 调用（diff 见 `patch-ogctiles-py3dtiles.diff`），镜像里补 py3dtiles 依赖。
2. **在 OpenDroneMap/entwine fork 修**：定位 `convert` 的 JSON 解析（`entwine/formats/cesium/tileset.cpp` / `entwine/util/config.cpp` / `entwine/types/srs.cpp`）与退出 double-free。周期更长，需要 C++ 构建环境。

## 五、文件说明

| 文件 | 用途 |
| --- | --- |
| `issue-odm.md` | **评论稿**：贴到 OpenDroneMap/ODM #2091 下（英文，已压缩到 GitHub 常用长度） |
| `followup-odm-2091.md` | **第二条评论稿**：根因定位结果（一行修复）补到 #2091 |
| `issue-entwine.md` | 向 OpenDroneMap/entwine（`ODM` 分支）提 **PR** 的描述（该仓库 Issues 已关闭） |
| `patch-entwine-tileset-arbiter.diff` | entwine 根因修复的 PR diff 草稿（一行） |
| `repro.sh` | 在 nodeodm 容器内一键复现脚本 |
| `patch-ogctiles-py3dtiles.diff` | ODM 层 py3dtiles 兜底补丁草稿（备选方案） |
| `SESSION-2026-12-08.md` | 当天全部事故、排查、改动与验证的汇总记录 |
| `deploy-3060.md` | 家里 3060 台式机的 GPU 版部署说明（含注意事项与回退） |
| `setup-nodeodm-3060.ps1` | 3060 一键构建修复镜像并启动容器的 PowerShell 脚本（带逐段中文注释） |
