# 航拍三维建模超大数据集上传（文件夹直选 / 大 ZIP 分片断点续传）与千张级稳跑升级方案

> **文档状态**：方案已评审确认，待后续排期开发实现。  
> **适用工程**：`my-nest`（NestJS 后端） + `vue-vite`（Vue 3 前端）  
> **目标规模**：突破当前 2GB 伪上限，平稳支持 **`D:\down\平遥公路段.zip`（974 张 / 3.27GB）** 乃至 **3 平方公里 4000~6000 张（15GB~35GB+）** 航拍工程数据的可靠上传与建模调度。

---

## 1. 现状诊断与真实瓶颈

以当前代码为基础排查，现有上传与建模前段存在 **4 处实际瓶颈**（当前安全上限仅约 `500MB ~ 1GB`）：

1. **无断点续传**：[reconstruction.js](file:///d:/xuexi/vue-vite/src/api/reconstruction.js#L74-L87) 与 [reconstructionList.vue](file:///d:/xuexi/vue-vite/src/pages/cesium/reconstructionList.vue#L1051-L1061) 通过单次 `POST /reconstruction/upload-zip` 上传整包，断网、刷新或超时即全量重传。
2. **Multer 纯内存接收**：[reconstruction.controller.ts](file:///d:/xuexi/nodes/nest/my-nest/src/reconstruction/reconstruction.controller.ts#L34-L38) 中 `FileInterceptor('file', { limits: { fileSize: 2GB } })` 未配置 `storage: diskStorage(...)`，导致整个压缩包先常驻 `file.buffer` 内存。
3. **`AdmZip` 全内存同步解包**：[reconstruction.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/reconstruction/reconstruction.service.ts#L218-L219) 使用 `new AdmZip(task.zipPath)`，会将整包再次读入 RAM 并阻塞 Node 主线程，易触发 OOM 并卡顿 SSE 推送。
4. **转发 NodeODM 单包全读 + 默认 5 分钟连接超时**：
   - [reconstruction.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/reconstruction/reconstruction.service.ts#L279-L289) 循环将所有解压图片通过 `fs.readFileSync` 全部转成 `Blob` 塞入单个 `FormData` 一次性 `fetch` 发往 NodeODM；
   - Node.js 原生 HTTP Server `requestTimeout` 默认值为 `300000ms`（5 分钟），慢速传大包极易断连。

---

## 2. 总体架构设计（双模式上传 + 全链路零大内存）

```
模式 A（主推）：浏览器文件夹直选 (webkitdirectory)
  └─ init 草稿 -> 分批并发直传 JPG (每批 10 张, 3 并发, diskStorage 直接落盘) -> 比对已传清单断点续传 -> commit 启动建模

模式 B（兼容）：大 ZIP 不限大小分片上传
  └─ 轻量文件指纹 -> 10MB 切片并发上传 (diskStorage 写 .part) -> 查已传分片索引断点续传 -> 流式顺序合并 -> yauzl 流式解压 (Zip-Slip 校验)

下游统一推送：
  └─ NestJS 按每批 <= 15 张 / <= 80MB 流式分批 POST /task/new/upload/{uuid} 至 NodeODM -> 全部传完再 /commit
```

---

## 3. 后端改造方案（`d:/xuexi/nodes/nest/my-nest`）

### 3.1 实体与草稿态管理
在 [reconstruction-task.entity.ts](file:///d:/xuexi/nodes/nest/my-nest/src/reconstruction/entities/reconstruction-task.entity.ts) 扩展（或利用现有 `options` JSON + 新状态枚举）：
- `ReconstructionStatus` 新增 `UPLOADING_DRAFT`（或沿用 `PENDING` 配合 `stage` 区分“等待分批上传”/“上传暂停”），确保未点 `commit` 的草稿任务不会被 `resumeUnfinishedTasks()` 误恢复轮询，且页面刷新后可继续续传。
- 任务工作目录固定为：`uploads/reconstruction/<taskId>/images/`（照片最终落盘点）与 `uploads/reconstruction/chunks/<uploadId>/`（ZIP 分片临时目录）。

### 3.2 新增「文件夹直选分批断点续传」接口
在 [reconstruction.controller.ts](file:///d:/xuexi/nodes/nest/my-nest/src/reconstruction/reconstruction.controller.ts) 与 [reconstruction.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/reconstruction/reconstruction.service.ts) 增加：
1. `POST /reconstruction/draft/init`
   - 接收 `{ name, flightId, quality, withDem, terrainMaxZoom, odmOptions, totalExpectedCount }`；
   - 校验白名单参数并落库创建草稿任务，返回 `{ taskId, imagesDir }`。
2. `GET /reconstruction/draft/:taskId/uploaded`
   - 扫描 `uploads/reconstruction/<taskId>/images/`（或读取任务目录下的快速索引 manifest），返回已落盘文件的 `{ relativePath, size }[]`；
   - 前端恢复上传时按 `relativePath + size` 精确过滤，已存在的直接跳过。
3. `POST /reconstruction/draft/:taskId/batch`
   - 使用 `FilesInterceptor('files', 30, { storage: diskStorage(...), limits: { fileSize: 100 * 1024 * 1024 } })`（单张/单批直落临时文件再校验并按 `relativePaths` 规范化移入 `images/`）；
   - **安全校验**：严格校验 `path.resolve(imagesDir, relPath)` 必须位于 `imagesDir` 内部，防止路径穿越；过滤非 `.jpg/.jpeg` 文件；
   - 支持幂等覆盖（同路径重传先写 `.tmp` 再 `rename` 替换，防止半截图片破坏重建）。
4. `POST /reconstruction/draft/:taskId/commit`
   - 统计 `images/` 内有效照片总数写入 `photoCount`；若 `photoCount === 0` 则拒绝启动；
   - 异步触发 `executeReconstructionPipeline(taskId, { skipExtract: true })`（直接跳过解压阶段进入 NodeODM 分批上传）。

### 3.3 升级「大 ZIP 分片断点续传 + 流式解压」
1. **分片接口组**：
   - `POST /reconstruction/zip-chunk/init`：接收 `{ fileName, fileSize, fileFingerprint, totalChunks, chunkSize }`，生成或复用同一 `fileFingerprint` 对应的 `uploadId`（断点持久化在 `chunks/<uploadId>/meta.json`）；
   - `GET /reconstruction/zip-chunk/:uploadId/status`：返回服务器上已完整落盘的分片下标 `uploadedChunks: number[]`；
   - `POST /reconstruction/zip-chunk/:uploadId/chunk`：`FileInterceptor('chunk', { storage: diskStorage(...) })` 将切片流式写入 `<uploadId>/<index>.part`（先写 `.tmp` 再 `rename` 保证原子性）；
   - `POST /reconstruction/zip-chunk/:uploadId/complete`：校验 `0..totalChunks-1` 齐全后，创建任务目录并通过 `fs.createReadStream` + `fs.createWriteStream` 顺序串联管道流合并为 `package.zip`（全程内存占用 < 几 MB），删掉切片目录并异步启动解压与建模。
   - **兼容旧接口**：保留 `POST /reconstruction/upload-zip`，但必须补上 `diskStorage`（不再用默认内存存储），并去掉硬性 2GB 限制或放宽配置项。
2. **流式解压替换 `AdmZip`**：
   - 显式安装依赖 `yauzl`（`npm install yauzl @types/yauzl`）写入 `my-nest/package.json`；
   - 在 `extractZipStreaming(zipPath, destDir)` 中按 Entry 打开读取流 `openReadStream` 并 `stream.pipeline` 写盘，遇到路径含有 `..` 或绝对路径直接丢弃（防 Zip-Slip 漏洞），仅提取 `.jpg/.jpeg`，完全摆脱单核阻塞与内存翻倍问题。

### 3.4 往 NodeODM 传图改为「分批流式提交」
改造 [reconstruction.service.ts](file:///d:/xuexi/nodes/nest/my-nest/src/reconstruction/reconstruction.service.ts#L279-L295)：
- NodeODM `/task/new/upload/:uuid` 原生支持多次 `POST` 追加文件（在 `/task/new/commit/:uuid` 前均可继续传）。
- 改为按 **每批最多 15 张且累计字节 ≤ 80MB** 分片打包发送（单批发送完毕立即丢弃 `FormData` 引用以便 GC 回收，或结合 `undici` / `axios` 流式文件句柄传输）；
- 单批上传失败时内置 **3 次指数退避重试**，并在日志及阶段里细化显示进度（例如 `12% -> 18%`：`正在上传相片至引擎 (420 / 974)`），彻底解决 974 ~ 6000 张图片传引擎时 NestJS 爆内存问题。

### 3.5 HTTP 超时与临时碎片清理
- 在 [main.ts](file:///d:/xuexi/nodes/nest/my-nest/src/main.ts#L143) 拿到 `httpServer = await app.listen(port, host)`，设置合理的超时上限（如 `httpServer.requestTimeout = 30 * 60 * 1000`），避免慢网大包请求被 5 分钟默认超时切断；
- 增加启动/定时清理任务：清理超过 48 小时且未关联完成任务的 `uploads/reconstruction/chunks/*` 孤儿碎片，避免占满磁盘。

---

## 4. 前端改造方案（`d:/xuexi/vue-vite`）

### 4.1 弹窗上传区升级为双模式（`reconstructionList.vue`）
- 在新建建模弹窗的上传区提供切换 Tab：
  - **Tab 1：选择照片文件夹 / 批量相片（推荐千张级任务）**
    - 原生隐藏 `<input type="file" webkitdirectory multiple accept=".jpg,.jpeg,.JPG,.JPEG">`（保留子目录结构 `file.webkitRelativePath`，完美适配类似 `平遥公路段/平遥上行建模航线1/*.jpeg`）；
    - 前端自动过滤非图片文件并展示统计条：`已识别 974 张航拍图（共 3.32 GB，来自 2 个子目录）`。
  - **Tab 2：上传 ZIP 压缩包（自动分片、支持断点续传）**
    - 移除“最大 2GB”限制提示，改为：`支持 .zip 格式，自动 10MB 分片上传并支持断点续传`。

### 4.2 轻量指纹与断点续传调度器（`src/utils/chunkUploader.js`）
- **指纹生成**：对大 ZIP 不做整包全量 MD5（3~30GB 浏览器全读会卡死），改为抽取 **`file.name + file.size + file.lastModified + 头尾/中段各 2MB 采样切片`** 计算轻量 SHA-256（WebCrypto `crypto.subtle.digest`），耗时 < 20ms；
- **并发与续传**：
  - 文件夹直传：并发度设为 `3`，每批打包 `10` 张（单请求约 `30~50MB`）；
  - ZIP 分片：并发度设为 `3`，每片 `10MB`；
  - 将进行中的 `taskId` / `uploadId` 与基础表单元数据缓存在 `localStorage` 中；支持按钮 **「暂停上传 / 继续续传 / 放弃草稿」**，刷新页面或断网重连后点击「继续续传」自动调用 `/uploaded` 或 `/status` 跳过已成功部分。

### 4.3 千张级数据集 `split` 分块自动护航
- 当识别到待传照片数 **`>= 300` 张**（如 `974` 张或 `4000+` 张）时，表单内弹出醒目告警提示卡片：
  - 展示当前识别张数与预计硬件要求；
  - 若当前未启用 `split` 参数，提供一键按钮 **「开启推荐分块参数 (split=250, split-overlap=150)」**，自动修改高阶参数并同步标注修改项数，防止单块点云/网格重建直接 OOM。
- 同时在页面或说明文档中提示管理员：Windows 本地运行 Docker 时建议配置 `%USERPROFILE%\.wslconfig` 放宽内存（例如 32GB 宿主机配 `memory=24GB`）；生产处理 4000~6000 张（3 平方公里级）需部署至 **128GB~512GB 大内存 + NVIDIA GPU 服务器（`opendronemap/nodeodm:gpu`）**。

---

## 5. 附录：待协同排查的另一关联问题（局部地形加载四周黑边）

用户在 Cesium 中开启本地 `terrain_tiles`（`createHybridTerrainProvider`）叠加 `orthophoto_tiles` 时，已观测到测区外接 `snapZoom` 矩形框四周出现一圈细长黑边/裂隙。后续可在地形优化阶段一并处理：
- **根因**：测区内部使用 ODM DEM 切出的 `localTerrain`，边界外立即切换为 `Cesium World Terrain`，两者在矩形接缝处存在数米级垂直高程差（含大地水准面 EGM96 与椭球高差异），导致露出瓦片裙边（Skirt）及深色球体底色（`baseColor: #0d1b2e`）。
- **改造方向**：生成 `bg_snap.asc` 时不再直接将测区边缘数值硬平推至 `snapZoom` 网格外框，而是在 `rawBounds -> snappedBounds` 缓冲带外缘做**边缘高程采样对齐 + 渐变羽化斜坡（Height Blending）**，使瓦片最外一圈顶点高程与全球地形无缝吻合（落差归零），即可消除矩形黑边。
