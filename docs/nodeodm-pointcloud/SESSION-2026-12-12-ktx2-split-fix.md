# SESSION 2026-12-12：split 叠罗汉修复 + KTX2 离线压缩 + 进度可视化

> 本次会话产出的全部改造、脚本、补丁与事故记录。迁移到家里 RTX 3060 机器前请通读第 7 节。

---

## 1. 成果总览

| # | 事项 | 状态 | 产物 |
|---|---|---|---|
| 1 | 容器 CPU 线程 4 → 12 | ✅ 已生效 | 容器重建，镜像标签 `my-nodeodm-cpu:base-20261212` |
| 2 | ODM split 模式 3D Tiles 子块叠罗汉修复 | ✅ 已生效 | 补丁 + 只读挂载 |
| 3 | 后端合块兼容多 transform 子块 | ✅ 已生效 | `tileset-merge.helper.ts` + 单测 |
| 4 | split 子块进度展示 + 预计剩余 | ✅ 已生效 | `reconstruction.service.ts` + `reconstructionList.vue` |
| 5 | 任务完成归档后自动从引擎移除 | ✅ 已生效 | `reconstruction.service.ts` |
| 6 | KTX2 + Meshopt 离线压缩脚本 | ✅ 已交付并实测 | `odm-demo/compress-3dtiles-ktx2.mjs` |
| 7 | KTX2 接入后端自动流程 | ⏳ 仅方案（第 4 节） | 未落地 |
| 8 | 前端日志时间 UTC → 本地 | ⏳ 待改 | `reconstructionList.vue` |

### 实测数据

| 任务 | 照片 | 分块 | 线程 | 耗时 | 结果 |
|---|---|---|---|---|---|
| 4d110a82-84df-4fcd-a348-5f4909261154 | 974 | 4 | 4 | 4h29m | KTX2 压缩 1789 瓦片：2903.9MB → 1126.9MB（-61.2%） |
| 3062762c-79a3-4ec9-9565-0158e506833e | 463 | 2 | 12 | 77.3 分钟 | 补丁验证通过，两块 transform 不同 |

---

## 2. 环境与配置现状

### 容器

```powershell
docker run -d --name nodeodm-cpu -p 3050:3000 `
  -v "D:\xuexi\nodes\nest\my-nest\uploads\odm_cache:/var/www/data" `
  -v "D:\xuexi\nodes\nest\my-nest\docs\nodeodm-pointcloud\ogctiles-patched.py:/code/opendm/ogctiles.py:ro" `
  --shm-size=4g --restart=always `
  my-nodeodm-cpu:base-20261212 --max-concurrency 12
```

| 项 | 值 |
|---|---|
| 镜像 | `my-nodeodm-cpu:base-20261212`（基于悬空镜像 `dffab505979c` 打 tag） |
| 端口 | 3050:3000 |
| 挂载 | `uploads/odm_cache` → `/var/www/data`；`ogctiles-patched.py` → `/code/opendm/ogctiles.py:ro` |
| 线程 | `--max-concurrency 12`（Ultra 5 125H：4P×2 + 8E + 2LPE = 14C18T，12 是甜点） |
| shm | 4g |

### 后端

- `ODM_URL` 默认 `http://127.0.0.1:3050`（**勿改 localhost**，Node fetch 会解析 IPv6 导致连不上）
- `max-concurrency` 在 `BLOCKED_ODM_OPTION_NAMES`，**后端不提交该参数**，任务 info 里的值来自容器启动参数
- 状态码（本镜像实测）：`{ QUEUED:10, RUNNING:20, FAILED:30, COMPLETED:40, CANCELED:50 }`

### 宿主机

| 项 | 设置 |
|---|---|
| 电源 | 接电源永不睡眠：`powercfg /change standby-timeout-ac 0` |
| 杀毒 | Defender 排除：`uploads\odm_cache`、`uploads\models`（火绒/联想杀毒需手动加） |
| WSL | `.wslconfig`: `[wsl2] memory=24GB` |

---

## 3. 已交付文件清单

### 3.1 ODM 补丁（容器侧）

| 文件 | 说明 |
|---|---|
| `docs/nodeodm-pointcloud/patch-3dtiles-split-origin.diff` | 标准 unified diff：`opendm/ogctiles.py` 增加 `_reference_lla_for_tree()`，子块改用自身 `coords.txt + proj.txt` 计算原点 |
| `docs/nodeodm-pointcloud/ogctiles-patched.py` | 补丁后的完整文件（只读挂载用） |

**根因**：split 子块 OBJ 是相对子块 `odm_georeferencing/coords.txt` 原点的局部坐标，但 `build_3dtiles()` 用的是 `opensfm/reference_lla.json`（项目级），导致所有子块叠在项目原点。

**验证判据**：各 `submodel_xxxx/3d_tiles/model/tileset.json` 的 `root.transform` 平移**互不相同**。

### 3.2 后端

| 文件 | 改动 |
|---|---|
| `src/reconstruction/tileset-merge.helper.ts` | 多子块合并：transform 相同→合并 children+加前缀；不同→逐块包裹；重算 `boundingVolume.box` 并集；`refine: ADD` |
| `src/reconstruction/tileset-merge.helper.spec.ts` | 3 个单测（含多 transform 用例与包围盒断言） |
| `src/reconstruction/reconstruction.service.ts` | ① `inspectSplitProgress()` 文件系统推断子块进度；② 完成归档后调用 `/task/<uuid>/remove`；③ 阶段文案与进度平滑映射 40%~85% |
| `src/reconstruction/odm-options.catalog.ts` | `max-concurrency` 在屏蔽名单（无需改） |

### 3.3 前端

| 文件 | 改动 |
|---|---|
| `vue-vite/src/pages/cesium/reconstructionList.vue` | `.stage-text` 支持换行完整显示 + hover title |

### 3.4 离线脚本

| 文件 | 说明 |
|---|---|
| `odm-demo/compress-3dtiles-ktx2.mjs` | 3D Tiles 1.0→1.1 升级 + gltfpack KTX2/Meshopt 压缩；CLI + `compressTilesetToKtx2()` API；原生 gltfpack 预检；并发池；按 submodel 打印进度 |
| `odm-demo/bin/gltfpack.exe` | 原生 C++ gltfpack（meshoptimizer v1.3，Windows x64） |
| `odm-demo/fix-submodel-offsets.py` | **一次性人工修复脚本**（硬编码本次经纬度，仅作历史参考，勿复用于其他任务） |
| `odm-demo/patch_ogctiles_tmp.py` | 补丁生成 + 容器干跑验证脚本 |
| `odm-demo/test/tileset-backup/` | 修复前 tileset.json 备份 |

> ⚠️ 提交 GitHub 前检查 `.gitignore` 是否排除了 `odm-demo/bin/`。如被排除：`git add -f odm-demo/bin/gltfpack.exe`。
> 上传到 3060（Linux）时，`gltfpack.exe` 需换成 `gltfpack-ubuntu.zip` 解压出的 `gltfpack`。

---

## 4. KTX2 接入后端自动流程（待落地）

### 4.1 新增 `src/reconstruction/ktx2-compress.helper.ts`

```ts
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';

export interface Ktx2Result {
    ok: boolean;
    skipped?: boolean;
    elapsedMs?: number;
    error?: string;
}

type LoggerLike = { log: (m: string) => void; warn: (m: string) => void };

/**
 * 异步调用独立脚本，把归档目录下的 3d_tiles/model 压成 model_ktx2。
 * - 输入/输出都在归档目录（odm_cache 会被引擎清理，不能作为输入）
 * - 输出已存在且完整则跳过（幂等）
 * - 失败只打日志，不影响任务成功与原 model 可用
 */
export function compressArchivedModelToKtx2(
    archivedModelDir: string,
    logger: LoggerLike,
    options: { concurrency?: number; mode?: 'etc1s' | 'uastc'; timeoutMs?: number } = {},
): Promise<Ktx2Result> {
    const { concurrency = 6, mode = 'etc1s', timeoutMs = 2 * 60 * 60 * 1000 } = options;
    const outputDir = path.join(path.dirname(archivedModelDir), 'model_ktx2');
    const scriptPath = path.resolve(process.cwd(), 'odm-demo/compress-3dtiles-ktx2.mjs');

    if (!fs.existsSync(path.join(archivedModelDir, 'tileset.json'))) {
        return Promise.resolve({ ok: false, error: '输入目录缺少 tileset.json' });
    }
    if (fs.existsSync(path.join(outputDir, 'tileset.json'))) {
        return Promise.resolve({ ok: true, skipped: true });
    }
    if (!fs.existsSync(scriptPath)) {
        return Promise.resolve({ ok: false, error: `压缩脚本不存在: ${scriptPath}` });
    }

    const startedAt = Date.now();
    return new Promise((resolve) => {
        const child = spawn(
            process.execPath,
            [scriptPath, '--input', archivedModelDir, '--output', outputDir,
             '--concurrency', String(concurrency), '--mode', mode],
            { cwd: process.cwd(), windowsHide: true },
        );

        let stderr = '';
        child.stderr.on('data', (d) => (stderr += d.toString()));
        child.stdout.on('data', (d) => logger.log(`[KTX2] ${d.toString().trimEnd()}`));

        const timer = setTimeout(() => {
            child.kill();
            resolve({ ok: false, error: `KTX2 压缩超时 (${timeoutMs}ms)` });
        }, timeoutMs);

        child.on('error', (err) => {
            clearTimeout(timer);
            resolve({ ok: false, error: err.message });
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                logger.warn(`[KTX2] 压缩失败 (exit ${code}): ${stderr.slice(-800)}`);
                resolve({ ok: false, error: stderr.slice(-800) });
                return;
            }
            resolve({ ok: true, elapsedMs: Date.now() - startedAt });
        });
    });
}
```

### 4.2 修改 `reconstruction.service.ts` 完成分支（`code === 40` 处）

```ts
// 现有：归档
this.archiveTaskArtifacts(odmUuid);

// 新增：异步生成 KTX2（fire-and-forget，失败不影响任务成功）
const archivedModelDir = path.join(this.modelsDir, odmUuid, '3d_tiles', 'model');
void compressArchivedModelToKtx2(archivedModelDir, this.logger, { concurrency: 6 })
    .then((res) => {
        if (res.skipped) {
            this.logger.log(`🧩 [${taskId}] KTX2 已存在，跳过`);
        } else if (res.ok) {
            this.logger.log(`🧩 [${taskId}] KTX2 压缩完成，耗时 ${Math.round((res.elapsedMs || 0) / 60000)} 分钟`);
        } else {
            this.logger.warn(`🧩 [${taskId}] KTX2 压缩未完成（原模型可用）: ${res.error}`);
        }
    });

// 现有：inspectTaskArtifacts / 更新数据库 / 移除引擎任务
const completedInfo = this.inspectTaskArtifacts(odmUuid);
```

### 4.3 修改 `inspectTaskArtifacts`（约 L1245）

```ts
const hasModelTiles = Boolean(resolveTaskFile('3d_tiles', 'model', 'tileset.json'));
const hasModelKtx2 = Boolean(resolveTaskFile('3d_tiles', 'model_ktx2', 'tileset.json'));

// urls（约 L1287）
modelTiles: hasModelKtx2
    ? `${urlPrefix}/3d_tiles/model_ktx2/tileset.json`
    : hasModelTiles
        ? `${urlPrefix}/3d_tiles/model/tileset.json`
        : null,
```

前端零改动：`reconstructionList.vue` 已读 `row.artifacts.modelTiles`。

### 4.4 可选：任务实体加 KTX2 状态

```ts
@Column({ type: 'varchar', length: 20, nullable: true })
ktx2Status?: 'processing' | 'done' | 'failed' | null;
```

### 4.5 注意

1. 输入必须是**归档目录**（`uploads/models/<uuid>/3d_tiles/model`），不是 `odm_cache`；
2. 异步不阻塞任务成功，但 Nest 重启会丢失进行中的压缩（重跑脚本即可）；
3. 并发 6 是安全值，最多 8；
4. 磁盘双份（model + model_ktx2），确认后再决定是否删原版。

---

## 5. split 进度展示（已实现）

### 后端 `inspectSplitProgress(odmUuid)`

- 扫描 `<odm_cache>/<uuid>/submodels/submodel_*`；
- 完工判据：`3d_tiles/model/tileset.json` 存在（不绑 `pc-ept`），回退 `odm_texturing_25d/*.glb` / `odm_orthophoto/*.tif`；
- 当前活跃子块：未完成中目录 mtime 最新者；
- 阶段文案：`分块重建 (1/2)：submodel_0001 · 预计剩余约 30 分钟`；
- 进度映射：`Math.max(原进度, min(85, 40 + round(done/total*45)))`，只升不降；
- 非 split 任务返回 null，零影响。

### 前端

- `.stage-text` 加 `flex:1; min-width:0; white-space:normal; word-break:break-all`，长文案换行完整显示；
- 模板加 `:title="row.stage"`。

---

## 6. 事故记录（重要教训）

### 6.1 NodeODM 孤儿清理误删缓存

**现象**：容器重启后，`odm_cache/4d110a82`（6.9G）被 `removeOrphanedDirectories` 删除。

**根因**：NodeODM 启动时 `Task.initialize()` 读取 `data/<uuid>/images` 和 `gcp`；某任务初始化失败（`ENOTDIR` 等）→ 未进入 `this.tasks` → 被判定为孤儿目录并删除。

**已做**：
- 任务完成归档后主动调用 `/task/<uuid>/remove`（后端新逻辑），不再累积；
- 归档目录 `uploads/models` 完好，成果未丢；
- 清理临时任务残留（`tmp/`）。

**教训**：重启容器前，先 `curl /task/list` 与 `odm_cache` 目录对账；**成果最终归属是 `uploads/models`，不是 `odm_cache`**。

### 6.2 Windows 卷 + 杀毒锁导致上传崩溃

**现象**：463 张上传 commit 阶段 `mv` 失败 20 次 → `EISDIR` → `Callback was already called` → Node 进程崩溃 → 容器重启 → 任务丢失。

**根因**：`tmp/`（容器内层）→ `data/`（Windows 挂载卷）跨文件系统 move，`mv` 的 copy 回退在目标父目录已存在时报 EISDIR；杀毒软件锁文件是放大器。

**缓解**：加杀毒排除（Defender 已加，火绒需手动）；若复现，给 `taskNew.js` 打补丁「先 `fs.rm(destImagesPath)` 再 mv」，只读挂载。

---

## 7. 迁移到家里的 RTX 3060 机器

### 7.1 Windows 专属项（Linux 上不适用）

| 项 | Windows | Linux |
|---|---|---|
| gltfpack | `odm-demo/bin/gltfpack.exe` | 换 `gltfpack-ubuntu.zip` 解压出的 `gltfpack` |
| 容器圆盘挂载 | `-v D:\...` | `-v /home/...` |
| 杀毒排除 | Defender + 火绒 | 不需要 |
| 电源设置 | `powercfg /change` | `systemd-inhibit` 或 `caffeinate` |

### 7.2 3060 GPU 部署（参考 `deploy-3060.md`）

- 镜像：`opendronemap/nodeodm:gpu`（CUDA 版）
- 启动：`--gpus all`，`--shm-size=32g`（如有大内存）
- 预期：特征提取/稠密匹配 5~15 倍，整体 3~6 倍
- **Obj2Tiles 切片仍为 CPU**（无 CUDA 实现），占 GPU 后总时长 ~24%

### 7.3 GPU 化边界（讨论结论）

| 阶段 | GPU 收益 | 结论 |
|---|---|---|
| 特征提取/匹配 | 5~15× | 值得 |
| BA / 增量式 SFM | 1.5~3×（本质串行） | 不值得 |
| DensifyPointCloud | 5~15× | 值得 |
| **Obj2Tiles 切片** | **无 CUDA 实现** | 自研可做（CPU+GPU 混合，3~4 个月） |
| KTX2 编码 | BasisU 无成熟 CUDA 实现 | 保持 CPU 多线程 |

**自研切片器建议边界**：GPU 只做纹理重采样 + mipmap；四叉树切分、LOD 减面、KTX2 编码用 CPU 多线程。目标把「Obj2Tiles + gltfpack 后处理」两步合并到 5~10 分钟。

---

## 8. 验证清单（每次任务完成后）

- [ ] 各子块 `tileset.json` 的 `root.transform` 互不相同（补丁生效）
- [ ] 根 `tileset.json`：`asset.version`、`children` 数 = 子块数、`refine: "ADD"`、`boundingVolume.box` 覆盖并集
- [ ] `uploads/models/<uuid>/3d_tiles/model_ktx2/tileset.json` 存在（手动/自动压缩后）
- [ ] 抽样 glb 的 `extensionsUsed` 含 `KHR_texture_basisu` + `EXT_meshopt_compression`
- [ ] 引擎 `/task/list` 与 `odm_cache` 目录一致（无幽灵任务）

---

## 9. 前端加载性能分析（3D Tiles 首屏慢）

### 9.1 实测数据（463 张 / 2 子块 / KTX2 版）

| 指标 | 数值 |
|---|---|
| glb 总数 | 330 |
| 总大小 | 459.5 MB |
| 平均单块 | 1.43 MB |
| P90 / 最大 | 2.4 MB / 3.58 MB |
| 单块结构 | **10 张 KTX2 纹理** + 2.1MB meshopt buffer |
| 本地 6 并发 | 16.8 MB/s（单连接 9.3 MB/s） |
| 响应头 | `Cache-Control: public, max-age=0`（**无缓存**） |
| 压缩 | 无 gzip |

### 9.2 为什么「一块块」地出现

Cesium 按视锥逐块调度，**每块必须下载完 + 解码完才能显示**。330 块 × 1.4MB = 460MB 传输 + 3300 次 KTX2 解码（每块 10 张），所以视觉上是逐块出现。

慢的三个放大器：

1. **单块 10 张 4K 纹理**（ODM 每个 submodel 15 张材质，切到每瓦片约 10 张）；
2. **`max-age=0` 无缓存**，每次刷新重下 460MB；
3. **HTTP/1.1 6 连接**（Express 默认），队列积压，16.8MB/s 上限。

> 注意：KTX2 解决的是**显存/闪烁**，不是首屏速度。KTX2 的 glb 与 b3dm 体积接近（纹理只是换编码），「一块块加载」依然存在。

### 9.3 当前参数（463 张任务实测）

| 参数 | 当前值 | 说明 |
|---|---|---|
| `texturing-single-material` | **未设置（false）** | 每块 **15 张独立纹理** |
| `max_texture_size` | **8192**（`stages/mvstex.py` 写死） | 单图集最大 8192² |
| `texture-format` | 未设置（PNG） | 无损 |
| `feature-quality` | low | — |
| `pc-quality` | lowest | — |
| `mesh-octree-depth` | 8 | — |

### 9.4 优化方案对比

| 方案 | 瓦片纹理数 | 单块大小 | 总大小 | 画质 | 结论 |
|---|---|---|---|---|---|
| 现状（多材质 8192） | ~10 张 | 1.4MB | 460MB | 基准 | — |
| **方案 A（推荐）** | **1 张** | **~300KB** | **~100MB** | 轻微下降（UV 打包效率降低，8192 下 ~12cm/px ≈ 照片 GSD，肉眼基本无感） | **快 5 倍且质量可接受** |
| 方案 B（仅预览） | 1 张 | ~20KB | ~7MB | 明显变糊（2048 下 ~49cm/px） | 只适合快速预览 |

### 9.5 方案 A 落地

创建任务时传：

```json
{ "name": "texturing-single-material", "value": true }
```

**`max_texture_size` 保持 8192 不动**（它是 ODM 内部写死值，改小会明显降质）。

预期：单块 1.4MB → 300KB，330 块总 460MB → ~100MB，首屏从 ~30 秒降到 6~8 秒。

### 9.6 附带优化（不重跑）

| 优先级 | 改动 | 效果 |
|---|---|---|
| 🥇 | 静态资源强缓存 `Cache-Control: public, max-age=31536000, immutable` | 二次打开秒开 |
| 🥈 | gzip 压缩（`compression` 中间件） | 传输 -20~30% |
| 🥉 | nginx 静态服务 + HTTP/2 | 吞吐 2~3× |

> 强缓存改动位置：`src/main.ts` 的静态 `setHeaders`（当前 `max-age=0`）。瓦片内容不可变，可安全用 immutable 长缓存。
