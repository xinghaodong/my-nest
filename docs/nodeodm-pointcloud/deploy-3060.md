# 3060 台式机 NodeODM 部署说明（带点云修复）

配套脚本：`setup-nodeodm-3060.ps1`。脚本内每一步都有中文注释，直接看脚本也能明白。

## 一、这台机器和家里 3060 机的区别

当前这台机器用的是 CPU 镜像 `my-nodeodm:latest` 派生出的修复镜像 `my-nodeodm:pointcloud-fix-20261208`（CPU 跑，18 核，18 张照片约 3 分钟）。家里的 3060 建议用 **GPU 镜像** `opendronemap/nodeodm:gpu`，稠密重建阶段会明显更快。但 GPU 镜像和 CPU 镜像的依赖不同，不能直接把当前机器的 `libentwine.so` 拷过去用，必须在 GPU 镜像里重新编译一次。脚本就是干这个的。

## 二、前置条件

1. Windows 已装好 NVIDIA 驱动，`nvidia-smi` 能正常输出。
2. Docker Desktop 已安装并启用 WSL2 后端，GPU 直通可用（可以先跑一次
   `docker run --rm --gpus all nvidia/cuda:12.0-base nvidia-smi` 验证）。
3. 磁盘预留至少 10GB（GPU 镜像约 6~8GB，加上构建中间层）。
4. 网络能访问 Docker Hub、GitHub 和容器内的 apt 源。公司网络受限时，先确认 Docker 能拉镜像。

## 三、使用步骤

1. 确认 `my-nest` 项目已经拷贝到这台机器，路径与脚本里的 `$ProjectRoot` 一致（默认 `D:\xuexi\nodes\nest\my-nest`）。
2. 确认 Docker Desktop 已启动。
3. 用管理员权限打开 PowerShell，进入脚本所在目录，执行：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup-nodeodm-3060.ps1
   ```

脚本会依次完成：

- 拉取 `opendronemap/nodeodm:gpu`
- 起一个临时容器，打 Obj2Tiles 的 `-t` 坐标轴补丁（Z-up，Cesium 不侧躺）
- 安装 cmake/g++，下载 entwine 的 `ODM` 分支源码
- 打上点云修复补丁（Arbiter 参数类型），Release 编译出一分钟的活儿，笔记本上大概 3~8 分钟
- 替换镜像里的 `libentwine.so.3.1.0`，用不存在的输入做一次冒烟验证（应报 `Could not read file`，而不是 `type_error.302`）
- 提交成 `my-nodeodm:gpu-fix-20261208`
- 启动生产容器 `nodeodm-gpu`，端口 3050，挂载 `uploads/odm_cache`，`--shm-size=4g`，`--restart=always`
- 调用 `http://127.0.0.1:3050/info` 做健康检查

## 四、 和后端 my-nest 对接

- `.env.development` 里保持：
  - `ODM_URL=http://127.0.0.1:3050`
  - `ODM_DATA_DIR=uploads/odm_cache`（必须和脚本里的 `$OdmCache` 是同一个目录）
- 后端代码已包含“成果自动归档到 `uploads/models`”的逻辑，任务成功后会自动把模型、点云、DEM、glb、日志复制出 NodeODM 的缓存目录。**前提是后端已重启并加载了新代码。**
- `.env.development` 里不需要额外配置 `MODELS_DIR`，不配就用默认的 `uploads/models`。需要改位置时再加。

## 五、验证清单

1. `curl http://127.0.0.1:3050/info` 返回 `engine: odm`，版本 3.6.x。
2. 在页面上传一版照片，等任务完成：
   - `uploads/odm_cache/<odmUuid>/3d_tiles/model/tileset.json` 存在
   - `uploads/odm_cache/<odmUuid>/3d_tiles/pointcloud/tileset.json` 存在，且同目录有若干 `.pnts`
   - `uploads/models/<odmUuid>/` 已自动归档
3. 浏览器打开 `/api/models/<odmUuid>/3d_tiles/model/tileset.json` 能取到 JSON。

## 六、日常运维（重要）

- 停止/重启容器一律用 `docker stop`，不要 `docker rm -f`。NodeODM 只在整点和正常关闭时写任务表，强杀会导致任务表与磁盘不一致，下次启动可能误删其他任务目录。这条是从一次真实事故里总结的，务必遵守。
- 重启前可以看一眼 `uploads/odm_cache/tasks.json`，确认里面没有“登记存在但目录已删”的条目。有的话先用
  `curl -X POST -d "uuid=<uuid>" http://127.0.0.1:3050/task/remove` 清掉，再 `docker stop`。
- NodeODM 默认会清理 48 小时前完成任务的缓存目录；成果已经被后端归档到 `uploads/models`，不受影响，但 `odm_cache` 里的原始任务目录会被回收，属正常现象。

## 七、回退与备选方案

- 脚本每次都会生成新的构建容器，旧镜像 `my-nodeodm:gpu-fix-*` 可以保留；出问题时
  `docker run` 回旧镜像即可，数据目录不变。
- 如果 3060 那台不符合 GPU 条件，也可以把当前机器的 CPU 修复镜像打包过去：
  ```powershell
  # 当前机器
  docker save my-nodeodm:pointcloud-fix-20261208 -o nodeodm-fix-cpu.tar
  # 3060 机器
  docker load -i nodeodm-fix-cpu.tar
  docker run -d --name nodeodm-cpu -p 3050:3000 -v "<odm_cache路径>:/var/www/data" --shm-size=4g --restart=always my-nodeodm:pointcloud-fix-20261208 --max-concurrency 4
  ```
  这条是纯 CPU 方案，能用但没有 GPU 加速，只适合临时使用。

## 八、文件位置

- 构建记录与问题总结：`SESSION-2026-12-08.md`
- 上游提交：`https://github.com/OpenDroneMap/entwine/pull/3`
- 上游问题：`https://github.com/OpenDroneMap/ODM/issues/2091`
