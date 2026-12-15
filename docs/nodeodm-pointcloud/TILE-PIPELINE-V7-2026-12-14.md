# 三维重建瓦片管线改造（v7.3）

> 日期：2026-12-14  
> 适用：my-nest + NodeODM + Obj2Tiles + Cesium  
> 状态：阶段一调查完成，本文件为执行提示词 + 实测结论汇总  
> 原则：分步执行、每步汇报；遇到与本文不符的现状先停下，不要猜；不要自动 commit。
>
> **v7.3 修订（2026-12-14，源码/容器复核后）**：
> - **修正 remove 路由**：NodeODM 只有 `POST /task/remove`（uuid 放 body），当前 `reconstruction.service.ts:994` 的 `/task/${uuid}/remove` 是 404，必须改。
> - **换容器名修正**：`nodeodm-cpu-old` 已被占用，改用 `nodeodm-cpu-base-20261212`。
> - **第一步路径记录**：容器默认 PATH 不含 `/code/SuperBuild/install/bin`，`command -v Obj2Tiles` 为空，必须用绝对路径；冒烟在 `/tmp` 跑，不覆盖生产二进制。
> - **补 `getTaskReport()`**：`reconstruction.service.ts:1564` 也解构 `hasModelKtx2`，删字段时一并删。
> - **归档校验兜底**：纯二维/DEM 任务没有 `model/tileset.json`，回退 `isArchiveComplete`；归档失败标记 FAILED + `task_failed`。
> - **helper/前端细节**：glb 1.1 建议省略 `content` 而非 `null`；`archiveAndMergeSubmodelModels` 异步要联动调用链；只删 `newcesium.vue` 局部 `applyHeightOffset`；`staticOptions` 拆出 `modelsStaticOptions`。
>
> **v7.2 修订（2026-12-14，合并 v11 施工细节）**：
> - `--max-texture-size` 主方案改为 **2048**，第三步与 **1024** 同条件 A/B，最终以实测决定。
> - `ODM_3D_TILES_LEAF` 改为 **leaf 下限/基准值**：实际 `leaf = max(env, max(宽,高)/32)`；最终 `docker run` 带 `-e ODM_3D_TILES_LEAF=32`；再由 `MAX_FINEST=6` 保险。
> - 第一步先记录容器内 `Obj2Tiles` 与 `ogctiles.py` 的实际路径，最后 COPY 到相同路径。
> - 第三步要求同条件跑 2048/1024 两组、贴两条实际命令、汇报 `leaf/finest/divisions/lods` 四个数、明确 `root.content` 处理方式和最终格式。
> - 第四步补 `findOne` 旧 `tilesetUrl` 覆盖、删死代码前全仓库 grep。
> - 第五步缓存调参要求改前/改后记录 `tileset.statistics` 与 Network。
> - 增加 Plan C：`b3dm + WebP`，用于 KTX2 在 b3dm 内也不兼容的情况。
> - 明确 external tileset 阈值：保持内联；瓦片数 >2 万或 tileset.json >5MB 再议。
>
> **v7.1 修订（2026-12-14，复核后）**：
> - 修正 `ODM_3D_TILES_LEAF` 语义，避免 1246m 子块被固定 32m 打成 64×64。
> - 单测夹具不再预设 `.glb`，按 A/B 最终选定格式调整。
> - `1024` 只是对比项之一，不再预设为绝对主方案。

---

## 0. 一句话结论

我们不是“模型面数太大”，而是**每个瓦片塞了 7 张 2048/4096 纹理**。

大疆智图每块只放 **1~3 张 1024×1024 WebP**，所以单块 200~800KB；  
我们的几何面数和大疆是一个量级（8k~11k 三角形/块），差距完全在**纹理打包 + 空间切分**。

新方案的关键不是换 b3dm/glb，而是：

1. `--single-material-per-part`：每块最多一张图集；
2. `--max-texture-size 2048`：主方案；第三步与 1024 同条件对比后定；
3. `--texture-format Ktx2`（或 `Webp`）；
4. `--octree` + 自适应 leaf：把空间切细、层级做深；
5. 去掉 `model_ktx2` 手工后处理，直接由 Obj2Tiles 产出。

---

## 0.1 架构整改总览（先看这个）

> 第 3~5 章是“为什么要改”的证据；**真正要执行的整改在第 7 章**。  
> 下面的表把原 v6 的四层整改逐项映射到本文章节，避免误以为本文只有大疆对比。

| 层 | 改什么 | 本文位置 |
|---|---|---|
| **ODM 镜像层** | 升级 Obj2Tiles 到 v1.12.0 + `libktx.so`；`ogctiles.py` 并入 split 原点补丁；新增 `--octree/--glb/--texture-format/--max-texture-size/--single-material-per-part/--ktx2-threads`；leaf 下限 + `MAX_FINEST`；Obj2Tiles 失败硬校验；Dockerfile 固化；去掉 RO mount | 2.3、2.4、7.2、7.3、7.7 |
| **Nest 后端** | 删 `hasModelKtx2` 双路径和 `model_ktx2`/compress 脚本死代码；保留并适配 `tileset-merge.helper.ts`；`cpSync` 改异步；`archiveTaskArtifacts` 返回 boolean、成功后才 remove 引擎任务、bak 回滚、独立 try/catch；`/models` 加 Cache-Control | 2.5、2.6、7.5、9 |
| **前端** | Cesium 版本默认不动，仅加载失败时处理；`cacheBytes=1GB`、`maximumCacheOverflowBytes=512MB`、`MSSE=20`；排查 `cullWithChildrenBounds=false`；删除死代码 `create3DTileset/load3DTilesModels` | 2.7、7.6 |
| **运维/回归** | Docker 构建上下文只用 `docker/nodeodm/`；Windows COPY 后 `chmod +x`；`ODM_3D_TILES_LEAF=32` 作为下限、受 `MAX_FINEST=6` 保护；换容器保留 `--max-concurrency 12`/`--shm-size=4g`/端口/挂载；旧容器 rename 不删；3060 单独处理 | 7.7、9 |
| **验收** | 离线 A/B：1024/2048 × KTX2/WebP × glb/b3dm；记录瓦片数、P95、最大块、总体积、层级、耗时、前端加载与静止请求；目标 P95 ≤1MB、最大 ≤1.5MB、瓦片 2000~3000、总体积 0.8~1.2GB | 7.4、8 |

### 本批明确不做

- 不升级/不统一 Cesium 版本（只有加载失败才处理）；
- 不照抄大疆的 external tileset JSON 与 8~9 层结构；
- 不引入 Meshopt/Draco 后处理（几何体积先实测，必要时以后再加）；
- 不做前端“流畅/均衡/高清”瓦片档位 UI，只留 `ODM_3D_TILES_LEAF` 入口；
- 不删除历史 `uploads/models/*/model_ktx2` 目录。

---

## 1. 执行方式与红线

### 1.1 执行方式

- 分步做，每步简短汇报后再继续；
- 遇到与本文描述不符的现状（版本、文件位置、参数名），**停下来汇报，不要猜**；
- 长命令必须带进度输出，不要静默跑；
- **不要自动 commit**；
- 旧成果不用管：不迁移旧瓦片；**代码层面不再生成/读取 `model_ktx2`**；历史 `model_ktx2` 目录保留不删；
- 已知 `my-nest` 工作区只有 `.env.development` 一处 `M`，不要覆盖。

### 1.2 红线

- 不要改 NodeODM `cancel/remove` 的官方语义：  
  `POST /task/cancel`、`POST /task/remove`、uuid 放 body 就是官方写法。  
  **例外/必须修**：当前 `reconstruction.service.ts:994` 的 `/task/${odmUuid}/remove` 是错的（404），  
  必须改成官方 `POST /task/remove` + `URLSearchParams({ uuid })`；这是修 bug，不是改语义。
- **mvstex 的 8192 不要动**：  
  那是存服务器硬盘的“原图”，浏览器不下载；  
  发到网页的瓦片在 Obj2Tiles 层压到 1024/2048 + KTX2/WebP 即可。
- 不要用 `--preset standard`：  
  它会设 `--max-texture-size 8192`、`--local`、`--zsplit`、`--decimation-mode Quality` 等；参数必须逐个显式传。
- 不要重编 ODM SuperBuild。
- 只改本任务涉及的文件，不格式化无关代码。
- **历史 `uploads/models/*/model_ktx2` 目录不要删**；“不保留双份”只指代码。

---

## 2. 已确认的现状

### 2.1 链路

```
前端传照片 → Nest(my-nest) → NodeODM 建模（大任务 split 成多个 submodel）
→ ogctiles.py 调 Obj2Tiles 切瓦片 → Nest 合并根 tileset → Cesium 加载
```

### 2.2 容器与镜像

| 项 | 实测 |
|---|---|
| 容器 | `nodeodm-cpu` |
| 镜像 | `my-nodeodm-cpu:base-20261212` |
| 端口 | `3050:3000` |
| 启动参数 | `--max-concurrency 12`、`--shm-size=4g`、`--restart=always` |
| 数据挂载 | `uploads/odm_cache:/var/www/data` |
| 补丁挂载 | `docs/nodeodm-pointcloud/ogctiles-patched.py:/code/opendm/ogctiles.py:ro` |

### 2.3 Obj2Tiles

| 项 | 实测 |
|---|---|
| 容器内版本 | **v1.4.0**（`1.4.0+7f60a54...`） |
| v1.4.0 支持 | `--divisions/--zsplit/--lods/--keeptextures/--split-strategy/--lat/--lon/--alt/--scale/--error/-t/--local` |
| v1.4.0 不支持 | `--glb/--b3dm/--texture-format/--max-texture-size/--lod-texture-scale/--octree/--progress/--single-material-per-part` |
| 官方最新 | **v1.12.0（2026-12-02）** |
| Linux64 包 | `Obj2Tiles-Linux64.zip`（12.5MB） |

v1.12.0 解压后是**两个文件**：

```
Obj2Tiles    25,135,653 bytes
libktx.so     5,442,048 bytes
```

sha256：

```
Obj2Tiles  79b474c5137774caefb4ffa03af442210f9f26576e1601ec6f7e8310402db779
libktx.so  257507ad9aa50e382dc4251bd65100e8f761fb41c438f060c7318ba52dd8330c
```

> **`libktx.so` 不是打包在单文件二进制里**，必须和 `Obj2Tiles` 放同一目录，或显式传 `--ktx-path`。只拷 25MB 二进制，`--texture-format Ktx2` 会失败。

v1.12.0 已确认支持：

- `--glb` / `--b3dm`
- `--texture-format Jpeg|Webp|Ktx2`
- `--max-texture-size`（默认 4096）
- `--lod-texture-scale`（默认 0.5）
- `--lods`（默认 3）
- `--octree` / `--zsplit`
- `--progress`（stdout 输出 JSON 行）
- `--single-material-per-part`
- `--ktx2-threads` / `--ktx2-quality` / `--ktx2-uastc`
- `--preset legacy|standard`

关键语义：

- `--octree` 下，`--divisions` 是**最粗 LOD 的空间切分深度**；  
  最细深度 = `divisions + lods - 1`。
- `--single-material-per-part`：每个切出来的 part 强制一个材质、每类贴图最多一张。  
  **它到底是“合并图集”还是“丢弃其他材质”，必须离线 A/B 实测。**
- `--preset standard` 会包含 `--local`；虽然同时传 `--lat/--lon` 可保留地理参考，但仍不要用。

### 2.4 split 原点补丁

- 运行中靠 **RO bind mount** 注入，**镜像内没有**；
- 镜像内 `ogctiles.py` 无 `_reference_lla_for_tree`，Obj2Tiles 调用仍只有旧参数；
- 改挂载源文件会立刻影响运行中的容器，跑任务时不要改；
- 最终镜像必须把补丁 `COPY` 进去，并去掉 RO mount。

### 2.5 打包与归档

| 项 | 现状 |
|---|---|
| NodeODM 打包 | `7z a -mx=0 -y -r ... 3d_tiles ...`，整目录递归，**无后缀筛选** |
| Nest 归档 | `fs.cpSync(recursive)` 整目录，**无后缀筛选** |
| 结论 | `.glb/.json/.ktx2` 不会被漏掉，不需要改后缀白名单 |

### 2.6 Nest 后端

| 项 | 现状 |
|---|---|
| `compress-3dtiles-ktx2.mjs` | **没有任何自动调用** |
| `model_ktx2` | 手工 CLI 产物 |
| `hasModelKtx2` | 只在 `inspectTaskArtifacts` 里做双路径回退 |
| `tileset-merge.helper.ts` | 只做 URI 前缀 + 包围盒并集 + `refine: ADD`，**无偏移修正代码** |
| `fs.cpSync` | service 两处（1256/1284）、helper 310、terrain 507 |
| `/models` 静态缓存 | **没有 Cache-Control** |

### 2.7 前端

| 项 | 现状 |
|---|---|
| Cesium npm | **1.137.0** |
| `public/Cesium` | **1.127** |
| MSSE | 32（点云 12） |
| cacheBytes | 4GB |
| maximumCacheOverflowBytes | 2GB |
| skipLevelOfDetail | true |
| 死代码 | `create3DTileset` 只被从未调用的 `load3DTilesModels` 引用 |

> 本批**不升级、不统一 Cesium 版本**；只有加载失败时才处理。

### 2.8 运行风险

- `tasks.json` 与磁盘目录不一致：4 条记录，只剩 `3062762c` 一个目录；
- NodeODM 启动会清理孤儿目录，**不要随意重启生产容器**；
- 启动日志显示已清理过 `070025a3`、`70d45678`、`d4ce9608`、`70c7f628`、`d8b197a3`；
- 历史 `4d110a82` 也曾被孤儿清理命中（当时已归档抢救）。

---

## 3. 大疆智图产物实测（核心参考）

### 3.1 K38

路径：`D:\codeFile\sihe\德商\3d模型\K38\terra_b3dms`

| 指标 | 数值 |
|---|---:|
| b3dm 数量 | **556** |
| 总体积 | **119.1 MB** |
| 平均 | 219.3 KB |
| 中位 | **210.5 KB** |
| P95 | 337.5 KB |
| 最大 | **429.6 KB** |
| 最小 | 6.4 KB |
| LOD 层数 | **9（L13~L21）** |
| 测区范围 | 约 920 × 285 m = **0.262 km²** |
| 瓦片密度 | **2122 块/km²** |
| 体积密度 | **455 MB/km²** |

各层块数：

```
L13 1、L14 1、L15 2、L16 8、L17 17、L18 34、L19 66、L20 139、L21 288
```

单块内部：

| 样本 | 体积 | 纹理 | 面数 |
|---|---:|---|---:|
| 中位块 | 210.5 KB | **1 张 1024×1024 WebP，129KB** | 8836 |
| 最大块 | 429.6 KB | **3 张 1024×1024 WebP**（139.2 + 142.4 + 66.7KB） | 9447 |

### 3.2 武城北收费站

路径：`D:\codeFile\sihe\德商\3d模型\武城北收费站\terra_b3dms`

| 指标 | 数值 |
|---|---:|
| b3dm 数量 | **756** |
| 总体积 | **227.8 MB** |
| 平均 | 308.6 KB |
| 中位 | **296.9 KB** |
| P95 | **606.0 KB** |
| 最大 | **766.0 KB** |
| 最小 | 76.0 KB |
| LOD 层数 | **8（L14~L21）** |
| 测区范围 | 约 515 × 679 m = **0.350 km²** |
| 瓦片密度 | **2162 块/km²** |
| 体积密度 | **651 MB/km²** |

各层块数：

```
L14 1、L15 2、L16 13、L17 24、L18 49、L19 95、L20 190、L21 382
```

单块内部：

| 样本 | 体积 | 纹理 | 面数 |
|---|---:|---|---:|
| 最小块 | 76.0 KB | 1 张 512×512 WebP，20KB | 5568 |
| 中位块 | 296.9 KB | **1 张 1024×1024 WebP，83KB** | 10818 |
| P95 | 606.0 KB | **2 张 1024×1024 WebP**（284.2 + 250.6KB） | 8470 |
| 最大块 | 766.0 KB | **2 张 1024 + 1 张 512 WebP**（276.9 + 393.1 + 4.6KB） | 10994 |

### 3.3 结构：external tileset

`Block_L15_1.json`、`Block_L17_2.json` **不是数据索引，而是 3D Tiles 规范里的 external tileset（外部瓦片集）**。

父 tileset 用：

```json
{ "content": { "uri": "Block_L15_1.json" } }
```

指向子 tileset；子 tileset 的 `root.content` 再指向 `Block_L15_1.b3dm`，并继续挂 children。

特点是：

- 把所有 b3dm 平铺在 `Block/`；
- 每层/每块一个 JSON 作为子入口；
- Cesium 按需加载子树；
- 这是 Smart3D / 大疆智图处理超大模型的常见做法。

**结论：Cesium 对内联 tileset 和 external tileset 都支持；我们 2000~3000 节点用内联完全够用，不需要照抄。**  
保持 Obj2Tiles 原输出结构和内联 `tileset.json`；瓦片数涨到 **2 万级**或 `tileset.json` 超过 **5MB** 再议 external tileset。

### 3.4 大疆的关键规律

1. **每块只放 1~3 张 1024×1024 WebP**，没有 2048/4096，也没有七八张纹理；
2. **几何面数和我们差不多**：8k~11k 三角形/块；
3. **大疆不是死守 200KB**：K38 中位 210KB，武城北中位 297KB、P95 606KB、最大 766KB；
4. **8~9 层是稀疏自适应树，不是满四叉树**：K38 总节点才 556 个，不是 4^9；
5. **每层一个 JSON 是结构选择，不是性能魔法**。

---

## 4. 我们当前产物实测

路径：`my-nest/uploads/models/3062762c-79a3-4ec9-9565-0158e506833e/3d_tiles`

### 4.1 当前 b3dm 生产模型

| 指标 | 数值 |
|---|---:|
| b3dm 数量 | 330 |
| 总体积 | **1227.8 MB** |
| 平均 | 3.72 MB |
| 中位 | 2.04 MB |
| **P95** | **12.27 MB** |
| **最大** | **20.50 MB** |
| 层级 | **3（LOD-0/1/2）** |

分层：

```
LOD-0：110 块，853.0 MB（平均 7.75 MB）
LOD-1：110 块，187.2 MB
LOD-2：110 块，187.6 MB
```

### 4.2 当前手工 model_ktx2

| 指标 | 数值 |
|---|---:|
| glb 数量 | 330 |
| 总体积 | **459.5 MB** |
| 平均 | 1.39 MB |
| 中位 | 1.39 MB |
| P95 | 2.51 MB |
| 最大 | 3.58 MB |

### 4.3 单块内部（根因）

model_ktx2 中位块 1.52MB，内部是 **7 张 KTX2**：

```
2048×2048  178.7 KB
2048×2048  374.0 KB
4096×4096  634.3 KB
512×512     46.8 KB
512×512     21.4 KB
256×256     14.3 KB
2048×2048  149.9 KB
合计纹理约 1.42 MB；三角形 11614
```

当前 b3dm 中位块 8.0MB，内部是同样的 7 张，但为 PNG：

```
2048 PNG   911.4 KB
2048 PNG  1986.2 KB
4096 PNG  3907.1 KB
512 PNG    158.4 KB
512 PNG     62.4 KB
256 PNG     40.5 KB
2048 PNG   740.1 KB
合计纹理约 7.8 MB；三角形 11614
```

### 4.4 每平方公里对比

| 产物 | 瓦片密度 | 体积密度 |
|---|---:|---:|
| 大疆 K38 | 2122 块/km² | 455 MB/km² |
| 大疆 武城北 | 2162 块/km² | 651 MB/km² |
| 我们当前 b3dm | 约 144 块/km² | 约 537 MB/km² |
| 我们当前 model_ktx2 | 约 144 块/km² | 约 201 MB/km² |

**结论：我们的总体积密度不高于大疆，问题是我们把体积集中在 330 个 1.5~8MB 的大块里；大疆把它摊成 556~756 个 200~800KB 的小块。**

---

## 5. 差距根因

| 差异 | 大疆 | 我们 |
|---|---|---|
| 每块纹理数量 | **1~3 张** | **7 张** |
| 纹理尺寸 | **1024**（少量 512） | 2048/4096 |
| 纹理格式 | WebP | b3dm 用 PNG；model_ktx2 用 KTX2 |
| 空间切分 | 细，几百到上千块 | 粗，330 块 |
| LOD 层数 | 8~9 层稀疏自适应 | 3 层 |
| 纹理打包 | 每块重新合图集 | Obj2Tiles v1.4 不重打包，一个瓦片碰到几个原材质就带几张 |

- **几何不是问题**：两边都是 8k~11k 三角形/块。
- **容器格式也不是问题**：b3dm/glb 都能加载。
- **核心问题是纹理打包 + 空间切分。**

---

## 6. 目标与验收基线

### 6.1 目标

- 优先 `--glb`；前端加载失败就回退 `--b3dm`；再不行用 Plan C：`b3dm + WebP`；
- `--max-texture-size` 主方案 **2048**，第三步与 **1024** 同条件对比后定；
- **验收只认“能加载、位置正确、不闪烁”**；
- 单块中位 **0.3~0.5 MB**；
- P95 **≤1 MB**；
- 最大 **≤1.5 MB**；
- 瓦片数 **2000~3000**；
- 层级 **5 左右**；
- 总体积 **0.8~1.2 GB**（超过 1.5GB 先调大 leaf）；
- 不再手工跑 `compress-3dtiles-ktx2.mjs`；
- 不再保留 `model/model_ktx2` 双份代码路径。

### 6.2 预期对比

| 指标 | 当前 b3dm | 当前 model_ktx2 | 新方案（single + 2048/1024） |
|---|---:|---:|---:|
| 单块中位 | 8.0 MB | 1.52 MB | **0.3~0.5 MB** |
| P95 | 12.3 MB | 2.51 MB | **0.6~0.9 MB** |
| 最大 | 20.5 MB | 3.58 MB | **1~1.5 MB** |
| 瓦片数 | 330 | 330 | **2000~3000** |
| 层级 | 3 | 3 | **5 左右** |
| 总体积 | 1.23 GB | 459 MB | **0.8~1.2 GB（可能到 1.5GB）** |
| 手工后处理 | 无 | 17~48 分钟 | **不需要** |
| 二次打开 | 全量重下 | 全量重下 | **浏览器缓存，几乎瞬时** |

**重要取舍：**

- 单块会明显变小，流式加载更顺；
- 但总块数增加 6~9 倍，总体积可能比 model_ktx2 更大；
- 这是“用小文件换流式体验”，和大疆的做法一致；
- 如果总流量/磁盘更敏感，把 leaf 调到 48~64m，减少瓦片数。

### 6.3 为什么必须两项一起上

| 组合 | 结果 |
|---|---|
| 只限尺寸（1024/2048），不加 single-material | 仍是约 7 张纹理，单块约 0.7~1MB |
| 只 single-material，不限尺寸 | 1 张 4096，单块约 0.6~1MB |
| **single-material + 2048/1024** | **1 张图集，单块约 0.3~0.6MB + 几何；以第三步 A/B 为准** |

---

## 7. 执行步骤

### 7.1 第 0 步：只检查，不动生产环境

只做两件事：

1. `my-nest` 与 `vue-vite` 两个仓库分别 `git status`；  
   `my-nest` 已知只有 `.env.development` 一处 `M`；`vue-vite` 应为干净。
2. 确认 `tasks.json` 里没有 RUNNING 任务（status code 20）。

不做备份、不 stop、不 rename 旧容器；旧成果不用管。

---

### 7.2 第 1 步：只验证新版 Obj2Tiles，不打最终镜像

1. 下载 `v1.12.0/Obj2Tiles-Linux64.zip`，放到构建上下文目录：

   ```
   my-nest/docker/nodeodm/obj2tiles-v1.12.0/
   ```

   放入 `Obj2Tiles`、`libktx.so`，并保留 `LICENSE.md`、`THIRD_PARTY_NOTICES.md`。

2. 校验 sha256（见第 2.3 节）。

3. **记录容器内实际路径**（最后打镜像时 COPY 到相同路径，不要猜）：

   ```bash
   docker exec nodeodm-cpu sh -c 'ls -la /code/SuperBuild/install/bin/Obj2Tiles; ls -la /code/opendm/ogctiles.py; echo PATH=$PATH'
   ```

   注意：容器默认 PATH **不包含** `/code/SuperBuild/install/bin`，  
   `command -v Obj2Tiles` 会返回空；必须用绝对路径 `/code/SuperBuild/install/bin/Obj2Tiles`。  
   汇报这两个实际路径，最后 COPY 到相同路径。

4. 真实跑一次 KTX2 编码，**不能只看 `--help`**：

   ```bash
   # 先把 release 解压到 /tmp/obj2tiles-v1.12/，不要覆盖生产二进制
   /tmp/obj2tiles-v1.12/Obj2Tiles input.obj /tmp/ktx2-smoke \
     --octree \
     --glb \
     --texture-format Ktx2 \
     --max-texture-size 2048 \
     --single-material-per-part \
     --lod-texture-scale 0.5 \
     --ktx2-threads 8 \
     --lat <lat> --lon <lon> --alt 0 -t
   ```

   输出目录必须在 `/tmp` 或 `odm-demo/test`，不要写 `uploads`。  
   输出 glb 或 b3dm 的 JSON 里必须出现 `KHR_texture_basisu`，才算 libktx 通过。  
   **不要直接覆盖 `/code/SuperBuild/install/bin/Obj2Tiles`**，以免影响运行中的生产容器。

5. 不替换生产容器；最终镜像等第 2 步改完 `ogctiles.py` 后再打。

> 先做 A/B 探测：`--single-material-per-part` 是“合并图集”还是“丢材质”。  
> 如果切出来的模型有洞/缺纹理，停止并汇报，不要继续。

---

### 7.3 第 2 步：改 `ogctiles.py`

#### 7.3.1 原点补丁

每个 submodel 用自己 `odm_georeferencing/coords.txt + proj.txt` 算经纬度；  
算不出回退项目级 `opensfm/reference_lla.json`；  
非 split 行为不变。

#### 7.3.2 Obj2Tiles 显式参数

主方案：

```bash
--octree \
--glb \
--texture-format Ktx2 \
--max-texture-size 2048 \
--single-material-per-part \
--lod-texture-scale 0.5 \
--ktx2-threads 8 \
--progress \
-t --lat {lat} --lon {lon} --alt {alt}
```

说明：

- `--glb` 是 3D Tiles 1.1；如果前端加载失败，回退不传 `--glb`（或 `--b3dm`），KTX2 保留。
- `--texture-format Ktx2`：显存优先；如果 b3dm 内 KTX2 加载异常，再试 `Webp`。
- `--max-texture-size 2048`：主方案；第三步用 1024 同条件对比清晰度与体积，最终以实测决定。1024 配约 39m 叶子约 3.8cm/像素，可能糊；2048 约 1.9cm/像素。不要一上来 4096。
- `--single-material-per-part`：每块最多一张图集；**必须先 A/B 验证不丢纹理**。
- `--ktx2-threads 8`：OOM 降到 4。
- `--ktx2-quality` 先默认 128；体积偏大再降 100~110。
- `--progress` 本批只加参数，不改 Nest 进度解析。
- 不加 `--zsplit`。

#### 7.3.3 层级自适应

```text
环境变量：
  ODM_3D_TILES_LEAF        默认 32；leaf 的“下限/基准值”，不是固定 leaf
  ODM_3D_TILES_MAX_FINEST  默认 6；最细空间深度的硬上限

leaf = max(ODM_3D_TILES_LEAF, max(模型宽, 模型高) / 32)
finest_raw = ceil(log2(max(宽,高) / leaf) - 1e-9)
finest     = min(finest_raw, ODM_3D_TILES_MAX_FINEST)
lods       = clamp(finest, 1, 6)
divisions  = max(0, finest - (lods - 1))
```

示例（实际执行时把四个数都汇报：`leaf/finest/divisions/lods`）：

- 800m、`LEAF=32` → leaf=32、finest=5、lods=5、divisions=1
- 200m、`LEAF=32` → leaf=32、finest=3、lods=3、divisions=1
- 1246m、`LEAF=32` → leaf≈38.9、finest=5、lods=5、divisions=1（不会爆成 64×64）
- 4km、`LEAF=32` → leaf=125、finest=5；**清晰度是否可接受以第三步实测为准，不可接受先汇报再定默认值，不要默默接受**
- 1246m、`LEAF=50` → leaf=50、finest=5（更粗，块数更少）
- 1246m、`LEAF=16` → 实际 leaf 仍为 38.9，低于自适应部分会被吞掉（见下方限制）

注意：

- `ODM_3D_TILES_LEAF` 是**下限/基准值**，不是固定 leaf；  
  这样 1246m 子块传 32 仍然得到 leaf≈38.9、finest=5，不会出现“固定 32 → 64×64”的爆炸。
- **最终 `docker run` 必须带 `-e ODM_3D_TILES_LEAF=32`**；不传时代码也用默认 32，但显式传便于审计。
- `MAX_FINEST=6` 是保险：即使尺寸计算异常，最细网格也不超过 64×64。
- **已知限制**：下限语义下，`LEAF=16` 无法让大测区变得更细（自适应值会赢）。  
  本批不做高清档 UI；将来要做“流畅/均衡/高清”时，再改为“目标 leaf + MAX_FINEST”语义，并重新 A/B。
- `ceil` 必须减 `1e-9`，避免 `32.0000000001` 多切一层。
- bounds 必须是投影米制（本项目是 EPSG:32649）；如果是经纬度，先转 UTM 再算宽高。
- bounds 文件缺失/解析失败时，回退 `lods=3, divisions=0`，不要用 0 宽高算 log。

#### 7.3.4 失败硬校验

`system.run` 之后必须检查：

```python
if not os.path.isfile(os.path.join(output_path, "tileset.json")):
    raise Exception("Obj2Tiles 未生成 tileset.json")
```

不要让异常只 `log.ODM_WARNING`，否则任务会“成功但没有模型”。

#### 7.3.5 固化

改动写进 Dockerfile/构建脚本，并保留一份 `.diff` 到 `docs/nodeodm-pointcloud/`，能一键还原。

---

### 7.4 第 3 步：离线 A/B 验证（通过才继续）

用现成 submodel OBJ 离线切，输出到 `/tmp` 或 `odm-demo/test`，不要写 `uploads`。

#### 7.4.1 组别

| 组 | 参数 | 重点 |
|---|---|---|
| A | **2048** + single + KTX2 + glb | 主方案；是否接近大疆；glb 是否可加载 |
| B | **2048** + single + KTX2 + b3dm | glb 失败时回退；KTX2 在 b3dm 内是否正常 |
| C | **1024** + single + KTX2 + A/B 胜出格式 | 与 A 同条件，只改 max-texture-size，对比体积/清晰度 |
| D | b3dm + WebP（Plan C） | 只有 KTX2 在 b3dm/glb 都不兼容时才跑；对齐大疆格式 |

要求：

- **除 `--max-texture-size` 外，其余参数必须完全一致**；把 2048 和 1024 两条实际命令都贴出来；
- 每组汇报实际 `leaf/finest/divisions/lods` 四个数；
- 如果 `single-material-per-part` 出现丢纹理/破洞，立即停止并汇报；
- 必须截图对比 `--single-material-per-part` 前后的近景纹理，确认没有丢材质/贴图区域（合并图集还是丢弃必须实测）。

#### 7.4.2 每组记录

- 瓦片总数、总体积
- 单块最大、P95、中位
- 实际层级数，以及 `leaf/finest/divisions/lods` 四个数
- 每块纹理张数、纹理尺寸、纹理格式
- 生成耗时
- 输出 `tileset.json` 的 `root.content` 是否非空
- `tileset.json` 的 `asset.version`（glb 组）
- 前端能否加载、位置是否正确
- 静止 2 分钟是否闪烁/循环请求
- `tileset.statistics`、Network 请求数、显存
- 最终选定格式（glb 或 b3dm）与选定 `max-texture-size`（2048 或 1024）

#### 7.4.3 验收线

- 对标大疆：单块中位 **210~300 KB**、P95 **600 KB 量级**
- 工程验收上限：中位 **≤0.5 MB**、P95 **≤1 MB**、最大 **≤1.5 MB**
- 瓦片数 **2000~3000**
- 总体积 **0.8~1.2 GB**（超过 1.5GB 先调大 leaf）
- 层级 **5 左右**
- 前端可加载、位置正确、静止无循环请求
- 二次打开明显走缓存
- 如果 2048 达不到体积目标但 1024 可以，需汇报“清晰度 vs 体积”的取舍，不要单方面决定

#### 7.4.4 格式说明

- b3dm / glb 都可以，前端能加载即可。
- 回退链：`glb + KTX2` → `b3dm + KTX2` → **Plan C：`b3dm + WebP`**。
- 不要求 `asset.version` 必须 1.1。
- 不需要照抄大疆的 external tileset JSON 或 8~9 层结构；  
  保持内联，瓦片数 >2 万或 `tileset.json` >5MB 再议。
- WebP 与 KTX2 都支持；优先 KTX2（显存），WebP 作为对齐大疆的备选。
- **最终选定格式明确汇报**；第四步单测按选定格式改，不要预设。
- `root.content` 非空时二选一：helper 合并保留它，或第二步加 `--no-root-content`；必须汇报选了哪个。

---

### 7.5 第 4 步：Nest 后端清理与归档可靠性

#### 7.5.1 单一入口

- 删除 `hasModelKtx2` 双路径回退，固定 `3d_tiles/model/tileset.json`；
  - `reconstruction.service.ts:1420` 的 `hasModelKtx2`；
  - `reconstruction.service.ts:1463-1467` 的 `modelTiles` 三元回退；
  - 返回对象里的 `hasModelKtx2` 字段一并删掉（约 1443 行）。
- 删除 `model_ktx2` 相关死代码和 `compress-3dtiles-ktx2.mjs`；
  - 脚本：`my-nest/odm-demo/compress-3dtiles-ktx2.mjs`（全仓库无调用点）；
  - `odm-demo/bin/gltfpack.exe` 是否删除可选：它只是离线工具，删了不影响新管线。
- **历史 `uploads/models/*/model_ktx2` 目录不要删。**
- `findOne` 仍直接返回数据库里的 `tilesetUrl`（`reconstruction.service.ts:1513-1519`）；  
  删掉 KTX2 偏好后，旧任务详情页可能仍显示 `model_ktx2` URL。  
  **必须**在 `findOne` 里也用 `inspectTaskArtifacts` 覆盖一次，保证新旧任务都走单一入口。
- `getTaskReport()` 也解构了 `hasModelKtx2`（`reconstruction.service.ts:1564`）；  
  删 `inspectTaskArtifacts` 字段时必须一并删掉，否则 TypeScript 编译报错。

#### 7.5.2 helper

- 保留 `tileset-merge.helper.ts`；
- 单测夹具按 A/B 最终选定格式调整：选 glb 就改 `.glb`；回退 b3dm 就保留 `.b3dm`；  
  helper 本身不依赖后缀，测试可参数化；
- 根 `boundingVolume` 取各块并集、`refine: ADD` 不变；
- 没 split 的单块任务直接用自己的 tileset；
- 离线确认 v1.12 输出的 `root.content` 是否非空；helper 合并要保留它；必要时用 `--no-root-content`。
- 代码位置：
  - 同 transform 分支（约 `tileset-merge.helper.ts:240-257`）目前只合并 `root.children`，会把 `root.content` 置 null；
  - 不同 transform 分支（约 `:258-272`）会整根包一层，保留 `root.content`；
  - 子块拷贝 `fs.cpSync` 在 `tileset-merge.helper.ts:310`。
- **3D Tiles 1.1 / glb 下，节点无内容建议直接省略 `content` 属性**，不要写 `content: null`；  
  当前 `:255` 和 `:269` 两处都是 null，需按最终格式调整。
- `archiveAndMergeSubmodelModels` 改异步后，函数签名与 `reconstruction.service.ts:1273` 调用点要联动 `async/await`；  
  不能只改 `:310` 的 `cpSync`。

#### 7.5.3 异步复制 + 归档安全（必须）

- `fs.cpSync(recursive)` 改异步复制：  
  `reconstruction.service.ts` 两处、`tileset-merge.helper.ts:310`、`terrain-tiles.helper.ts:507`。
- `reconstruction.service.ts:985` 的 `archiveTaskArtifacts` 必须 `await`；  
  否则紧随其后的 `inspectTaskArtifacts` 会在拷贝完成前执行，完工 URL 为空。
- **现状 bug（必须先修）**：`reconstruction.service.ts:994` 调用的是 `/task/${odmUuid}/remove`，  
  但 NodeODM 只有 `POST /task/remove`（`/var/www/index.js:609`，uuid 放 body），所以每次都是 404；  
  `3062762c` 完成后仍留在 `tasks.json` 就是这个原因。  
  第四步同步改为 `POST /task/remove` + `URLSearchParams({ uuid: odmUuid })`。
- `archiveTaskArtifacts` 改成返回 `boolean`：
  - 先判断缓存是否有模型产物：
    - 若 `srcDir/3d_tiles/model/tileset.json` 存在，或 `findSubmodelModelDirs(srcDir/submodels)` 非空：  
      强校验 `finalDest/3d_tiles/model/tileset.json`；
    - 否则（纯二维/DEM 或关闭 `3d-tiles`）：  
      回退 `isArchiveComplete(srcDir, finalDest)` 校验 ortho/dem/task_output/options；
  - **以上校验通过**，才调用 `POST /task/remove` + body；
  - 失败时**保留 tmpDest 和引擎缓存**，不要删 tmp，  
    任务更新为 `ReconstructionStatus.FAILED`，并 `notifyTaskEvent('task_failed')`；
  - 不要先 `rm finalDest`，改为 `finalDest → finalDest.bak → tmp → finalDest`，成功后再删 bak；
  - 如果 `tmp → finalDest` 再次失败，先 `bak → finalDest` 还原，再保留 tmp 并返回失败；
  - 985 处用**独立 try/catch**，归档异常不能落进外层“NodeODM 网络错误”的 catch（此时 interval 已 clear，任务会永远卡住）。

#### 7.5.4 缓存头

`/models` 静态服务：

- 瓦片（`.glb/.b3dm/.ktx2/.jpg/.png` 等）：  
  `Cache-Control: public, max-age=31536000, immutable`
- `tileset.json`：`Cache-Control: no-cache`
- 建议所有 `.json` 都给 `no-cache`，避免 `layer.json` 等被长期缓存。
- **注意**：`main.ts:28` 的 `staticOptions` 目前同时用于 `/uploads` 和 `/models`；  
  加缓存头时应拆出 `modelsStaticOptions`，只挂到 `/models`/`/api/models`，  
  避免上传的原始照片被 1 年 immutable 缓存。

compression 中间件本批不装，只汇报现状（当前未安装）。

#### 7.5.5 后端代码位置清单

| 改动 | 文件 / 位置 | 说明 |
|---|---|---|
| 删 KTX2 双路径 | `reconstruction.service.ts:1420`、`:1443`、`:1463-1467`、`:1564` | `hasModelKtx2` 判断、返回字段、`modelTiles` 三元回退、`getTaskReport` 解构 |
| 归档调用 await | `reconstruction.service.ts:985` | 必须 `await this.archiveTaskArtifacts(...)`，并用独立 try/catch |
| 归档实现 | `reconstruction.service.ts:1232-1297` | 返回 boolean；失败保留 tmp 和引擎缓存 |
| 先删后 rename | `reconstruction.service.ts:1287-1290` | 改为 `finalDest → finalDest.bak → tmp → finalDest`，成功后删 bak |
| 归档失败 catch | `reconstruction.service.ts:1292-1297` | 不再 `rmSync(tmpDest)`；失败时先 `bak → finalDest` 还原 |
| 归档后 remove | `reconstruction.service.ts:992-1007` | **现状 994 行 `/task/${uuid}/remove` 是 404**；改为 `POST /task/remove` + body，且归档校验通过才调用 |
| 完工探测 | `reconstruction.service.ts:1396-1473` | `inspectTaskArtifacts`，删 KTX2 分支后固定 `model/tileset.json` |
| 归档完整性 | `reconstruction.service.ts:1127-1155` | 有模型产物时强校验 `model/tileset.json`；纯二维/DEM 任务回退 `isArchiveComplete` |
| 存档修复 | `reconstruction.service.ts:1160-1177` | `repairExistingSplitArchives`，启动时扫描历史 split 归档 |
| cpSync（目录） | `reconstruction.service.ts:1256`、`:1284` | `ARCHIVE_DIRS` 拷贝、terrain 保留 |
| cpSync（子块） | `tileset-merge.helper.ts:310` | 子 model 目录拷贝 |
| cpSync（地形） | `terrain-tiles.helper.ts:507` | 地形输出拷贝 |
| 静态缓存头 | `main.ts:27-52`、`:55-74` | 拆出 `modelsStaticOptions`，只给 `/models`/`/api/models` 加 Cache-Control |
| compression | `package.json` | 当前未安装，本批只汇报 |

---

### 7.6 第 5 步：前端（仅加载失败时才动）

1. **Cesium 版本默认不动**；能加载就保持现状，不升级、不统一。
2. 只有第 3 步实测加载失败时才处理：
   - 先回退 `--b3dm`；
   - 再不行才考虑 Cesium 版本/静态资源；
   - 升级前先汇报，不要擅自改。
3. 缓存参数（与版本无关，单独做）：
   - `cacheBytes` 初值 **1GB**；
   - `maximumCacheOverflowBytes` **512MB**；
   - MSSE **20**（16~24 可调），写清取值理由；
   - **改前、改后各记录一次** `tileset.statistics` 与 Network 静止请求情况，再决定是否调到 1.5GB；
   - `cullWithChildrenBounds=false` 纳入静止循环请求排查。
4. 删除死代码加载器：`create3DTileset` 只被未调用的 `load3DTilesModels` 引用；  
   **删前全仓库 grep 确认无其他引用**，不要只看当前文件。

#### 7.6.1 前端代码位置清单

| 项 | 文件 / 位置 | 现值 / 说明 |
|---|---|---|
| 3D Tiles 加载参数 | `src/composables/useCesiumModels.js:121-144` | `cacheBytes 4GB`、`overflow 2GB`、MSSE 32（点云 12） |
| 跳级加载 | 同上 `:129-135` | `skipLevelOfDetail=true`、`skipLevels=1`、`baseScreenSpaceError=1024` |
| 子包围盒剔除 | 同上 `:138` | `cullWithChildrenBounds=false`，纳入静止循环请求排查 |
| 死代码加载器 | `src/pages/cesium/newcesium.vue:1150-1169` | `create3DTileset`，1GB/32、`skipLevelOfDetail=false` |
| 死代码调用 | 同上 `:1239-1246` | `load3DTilesModels` 全文件无调用点 |
| 死代码偏移 | 同上 `:1172-1190` | 只删 `newcesium.vue` 的局部 `applyHeightOffset`；不要删 `useCesiumModels.js` 里导出的同名正常函数 |
| CESIUM_BASE_URL | 同上 `:219`；`useCesiumViewer.js:62` | `./Cesium` / `/Cesium`；静态资源是 1.127 |
| Cesium npm 版本 | `package.json:33`、`package-lock.json` | 声明 `^1.127`，实际安装 **1.137.0** |
| 请求调度 | `useCesiumViewer.js:62-66` | `RequestScheduler.maximumRequestsPerServer = 18` |
| 版本混用 | `public/Cesium/Cesium.js` | 头部写 1.127；npm 主库 1.137；本批默认不动 |

#### UI 参数说明（不需要改）

- 三档预设控制建模质量，不控制瓦片压缩。
- `3d-tiles` 保持 true。
- `feature-quality/pc-quality/mesh-octree-depth/mesh-size` 影响几何和纹理细节，从而影响单块大小。
- `auto-boundary` 影响 bounds 和 leaf，建议 standard/full 保持开启。
- `split/split-overlap` 影响 submodel 数量，每个 submodel 独立算 leaf。
- `dsm/dtm/ortho/gltf/pc-classify` 只影响额外成果，不影响 3D 瓦片压缩。
- `texturing-single-material`（ODM）≠ `--single-material-per-part`（Obj2Tiles）；先只加后者。
- 本批不做“流畅/均衡/高清”瓦片档位 UI；只保留 `ODM_3D_TILES_LEAF` 环境变量入口。

---

### 7.7 第 6 步：打镜像 + 换容器

#### 7.7.1 构建

- **构建上下文必须只用 `docker/nodeodm/`**，不要用仓库根目录（`uploads` 12GB + `odm_cache` 24GB 会卡死）。
- Dockerfile `FROM my-nodeodm-cpu:base-20261212`：
  - COPY `Obj2Tiles` + `libktx.so` 到**第一步记录的实际路径**（两者同目录）；
  - COPY 改完的 `ogctiles.py` 到**第一步记录的实际路径**；
  - COPY `LICENSE.md`、`THIRD_PARTY_NOTICES.md`；
  - `RUN chmod +x /code/SuperBuild/install/bin/Obj2Tiles`；
  - `ENV OBJ2TILES_KTX=/code/SuperBuild/install/bin/libktx.so`。

构建：

```bash
docker build \
  -f docker/nodeodm/Dockerfile \
  -t my-nodeodm-cpu:ktx2-20261214 \
  docker/nodeodm
```

#### 7.7.2 临时容器验证

- `Obj2Tiles --version` 必须是 `1.12.0`；
- `test -x /code/SuperBuild/install/bin/Obj2Tiles`；
- `grep _reference_lla_for_tree /code/opendm/ogctiles.py` 命中；
- `grep -- --texture-format /code/opendm/ogctiles.py` 命中；
- `grep -- --octree /code/opendm/ogctiles.py` 命中；
- `grep ODM_3D_TILES_MAX_FINEST /code/opendm/ogctiles.py` 命中；
- 再跑一次 KTX2 冒烟，输出含 `KHR_texture_basisu`。

#### 7.7.3 换容器

- `docker stop nodeodm-cpu && docker rename nodeodm-cpu nodeodm-cpu-base-20261212`，不 `rm`；  
  **`nodeodm-cpu-old` 已被占用**（镜像 `my-nodeodm:latest`，Exited 3 天），不要复用；  
  如果坚持用 `nodeodm-cpu-old`，先确认旧容器可清理或先改名。
- 新容器保留现有参数：

```bash
docker run -d --name nodeodm-cpu \
  -p 3050:3000 \
  -v <odm_cache>:/var/www/data \
  --shm-size=4g --restart=always \
  -e ODM_3D_TILES_LEAF=32 \
  my-nodeodm-cpu:ktx2-20261214 \
  --max-concurrency 12
# ODM_3D_TILES_LEAF=32 是“下限/基准值”，不是固定 leaf；
# 1246m 子块实际 leaf=max(32, 38.9)=38.9，finest=5，不会爆成 64×64。
# 另受 ODM_3D_TILES_MAX_FINEST（默认 6）硬上限保护。
```

- **去掉 ogctiles 的 RO mount**（新镜像已内置）；
- 3060 那台没有本地 base 镜像：用 `docker save/load` 或另写 GPU 版 Dockerfile，不要直接套用。

#### 7.7.4 预期改动文件清单

| 文件 | 动作 | 内容 |
|---|---|---|
| `docker/nodeodm/Dockerfile` | 新增 | FROM base、COPY 二进制/`libktx.so`/`ogctiles.py`、`chmod +x`、`ENV OBJ2TILES_KTX` |
| `docker/nodeodm/obj2tiles-v1.12.0/Obj2Tiles` | 新增 | v1.12.0 Linux64 二进制 |
| `docker/nodeodm/obj2tiles-v1.12.0/libktx.so` | 新增 | 与二进制同目录 |
| `docker/nodeodm/obj2tiles-v1.12.0/LICENSE.md` | 新增 | 许可证 |
| `docker/nodeodm/obj2tiles-v1.12.0/THIRD_PARTY_NOTICES.md` | 新增 | 第三方声明 |
| `docker/nodeodm/ogctiles.py` | 新增/修改 | 原点补丁 + 新参数 + adaptive leaf + 失败硬校验 |
| `docs/nodeodm-pointcloud/ogctiles-patched.py` | 修改 | 与部署副本保持同步；注意它是运行中容器的 RO 挂载源 |
| `docs/nodeodm-pointcloud/patch-3dtiles-*.diff` | 新增/更新 | 可一键还原的 diff |
| `src/reconstruction/reconstruction.service.ts` | 修改 | 删 KTX2 双路径、异步 cp、归档安全、remove 条件 |
| `src/reconstruction/tileset-merge.helper.ts` | 修改 | `fs.promises.cp`；root.content 保留 |
| `src/reconstruction/tileset-merge.helper.spec.ts` | 修改 | 夹具按 A/B 格式；补 root.content 用例 |
| `src/reconstruction/terrain-tiles.helper.ts` | 修改 | `fs.promises.cp` |
| `src/main.ts` | 修改 | 静态 Cache-Control |
| `vue-vite/src/composables/useCesiumModels.js` | 修改 | `cacheBytes 1GB`、溢出 512MB、MSSE 20 |
| `vue-vite/src/pages/cesium/newcesium.vue` | 修改 | 删除 `create3DTileset/load3DTilesModels` 死代码 |
| `my-nest/odm-demo/compress-3dtiles-ktx2.mjs` | 删除（可选） | 无调用点；删了不影响新管线 |
| `my-nest/odm-demo/bin/gltfpack.exe` | 删除（可选） | 仅离线工具 |
| `docs/nodeodm-pointcloud/deploy-3060.md` | 修改 | 更新镜像名 |

**不需要改：**

- 数据库表结构、API 契约；
- `tileset-merge.helper.ts` 的 URI 前缀/包围盒/`refine` 逻辑；
- NodeODM `cancel` 调用；`remove` 只修正 URL/body 为官方写法，不改语义；
- mvstex 的 `max_texture_size`；
- ODM SuperBuild。

---

## 8. 最终验收

- split 任务各 submodel 位置正确、不叠罗汉，根 tileset 加载全部子块。
- Cesium 静止视角 2 分钟无闪烁、无循环请求；常用距离清晰度可接受（截图）。
- 单块 P95 ≤1MB、最大 ≤1.5MB；瓦片数 2000~3000；总体积 0.8~1.2GB。
- 后端前端构建/类型检查通过，贴命令和结果。
- `git diff --stat` + 关键 diff。
- 三句话总结：改了什么、怎么验证的、还有什么风险。
- **不要 commit**，等看完 diff 再决定。

---

## 9. 必须提前修的风险清单

1. **Docker 构建上下文 36GB**  
   仓库根目录没有 `.dockerignore`；`uploads/models` 12GB + `uploads/odm_cache` 24GB。  
   必须用 `docker build -f docker/nodeodm/Dockerfile docker/nodeodm`，不要用仓库根目录做 context。

2. **归档失败 + 修好 remove 路由后，会误删引擎缓存**  
   当前 994 行 remove 是 404，所以暂时“没删”，但 `archiveTaskArtifacts` 的 catch 只打日志、删 tmp、不抛错；  
   一旦按第 9 条把 remove 路由修对，如果归档失败仍会继续 remove，把引擎缓存删掉；  
   且先 `rm finalDest` 再 `rename tmp`，Windows 被锁时旧归档和 tmp 都可能丢。  
   按 7.5.3 改为返回 boolean、验证后 remove、保留 tmp、bak 回滚、独立 try/catch。

3. **Windows COPY 后二进制可能没有执行权限**  
   Dockerfile 必须 `RUN chmod +x /code/SuperBuild/install/bin/Obj2Tiles`；  
   建议 `ENV OBJ2TILES_KTX=/code/SuperBuild/install/bin/libktx.so`。

4. **`leaf` 环境变量语义（v7.2 合并 v11）**  
   `ODM_3D_TILES_LEAF` 是**下限/基准值**，实际 `leaf=max(env, max(宽,高)/32)`；  
   最终 `docker run` 带 `-e ODM_3D_TILES_LEAF=32`；  
   1246m 子块实际 leaf≈38.9、finest=5，不会爆成 64×64；`MAX_FINEST=6` 是保险；  
   4km 时 leaf=125m、finest=5，清晰度需第三步/后续大任务实测，不可接受先汇报；  
   该语义下“高清 16m”对大测区无效，将来做档位 UI 时再改为“目标 leaf + MAX_FINEST”。

5. **Obj2Tiles 失败目前会被吞**  
   `ogctiles.py` 里 `system.run` 外层 catch 只 `log.ODM_WARNING`；  
   新版参数失败（libktx 没加载、OOM、拼错）时任务仍会跑完，最后没有 3D Tiles。  
   调用后加硬校验：`tileset.json` 不存在就 `raise` 或 `ODM_ERROR`。

6. **Cesium 版本混用**  
   npm 1.137 + `public/Cesium` 1.127；本批不管，能加载即可。  
   如果加载失败，再统一版本；v1.12 的 glb 大坐标写法官方只验证到 1.147，但我们的 OBJ 是局部坐标（顶点 439/489/734），大概率不触发。

7. **`root.content`**  
   `tileset-merge.helper.ts` 同 transform 分支会把 root content 置 null；  
   split 补丁后 transform 不同，走 wrap 分支会保留 root content。  
   需离线确认 v1.12 输出的 root content 是否非空；必要时用 `--no-root-content`。

8. **外部 tileset JSON 不需要照抄**  
   Obj2Tiles v1.12 没有 external tileset 参数；我们 2000~3000 节点内联即可。  
   强行改造需要后处理拆树、改写 URI，还要让 helper 处理 JSON 引用，风险和收益不匹配。

9. **NodeODM remove 路由写错（现网 bug，必须修）**  
   `reconstruction.service.ts:994` 调用 `/task/${odmUuid}/remove`，但 NodeODM 只有 `POST /task/remove`（`/var/www/index.js:609`，uuid 放 body），所以每次 404。  
   `3062762c` 完成后仍留在 `tasks.json` 就是这个原因。必须改成 `POST /task/remove` + `URLSearchParams({ uuid: odmUuid })`。

10. **`nodeodm-cpu-old` 已被占用**  
    已存在一个 Exited 的 `nodeodm-cpu-old`（镜像 `my-nodeodm:latest`），`docker rename nodeodm-cpu nodeodm-cpu-old` 会冲突。  
    换容器时改用 `nodeodm-cpu-base-20261212`；不要复用 old。

11. **纯二维/DEM 任务没有 `3d_tiles/model/tileset.json`**  
    关闭 `3d-tiles` 或 `skip-3dmodel` 时，只有正射/DSM/DTM，没有模型 tileset；  
    归档校验不能硬要求 `model/tileset.json`，应按 7.5.3 回退 `isArchiveComplete`。

12. **glb / 3D Tiles 1.1 的 `content: null`**  
    `tileset-merge.helper.ts:255`、`:269` 目前写 `content: null`；  
    glb 1.1 下建议直接省略 `content` 属性，至少不要输出 null。

13. **`getTaskReport()` 也解构 `hasModelKtx2`**  
    `reconstruction.service.ts:1564`；删 `inspectTaskArtifacts` 字段时必须一并删，否则 TS 编译报错。

14. **`staticOptions` 同时用于 `/uploads` 和 `/models`**  
    `main.ts:28` 的 `staticOptions` 被两处复用；加 Cache-Control 时要拆出 `modelsStaticOptions`，  
    否则上传的原始照片也会被 1 年 immutable 缓存。

---

## 10. 一句话给执行方

> 我们不是模型面数太大，而是每个瓦片塞了 7 张 2048/4096 纹理。  
> 大疆每块只放 1~3 张 1024 WebP，所以 200~800KB。  
> 核心参数是 `--single-material-per-part + --max-texture-size 2048（与 1024 对比） + KTX2/WebP + --octree`；  
> 不要照抄外部 tileset JSON 和 9 层结构。  
> 先修 Docker 构建上下文、归档失败误删引擎任务、Windows 二进制 chmod、leaf 环境变量闭环、Obj2Tiles 失败硬校验，再做 A/B 实测。
