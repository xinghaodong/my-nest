# =============================================================================
# 3060 台式机 NodeODM 环境搭建脚本（含点云 3D Tiles 修复补丁）
#
# 作用：
#   1. 基于官方 GPU 镜像 opendronemap/nodeodm:gpu 打两个补丁：
#        a) Obj2Tiles 坐标轴补丁（-t / --y-up-to-z-up），保证 Cesium 中模型不侧躺
#        b) entwine convert 修复补丁（Arbiter 构造函数参数类型），保证点云 3D Tiles
#           能正常生成；不使用该补丁会报 json type_error.302，点云目录为空
#   2. 编译并替换 libentwine.so.3.1.0，提交成新镜像 my-nodeodm:gpu-fix-20261208
#   3. 用新镜像启动生产容器 nodeodm-gpu，数据目录挂载到 my-nest/uploads/odm_cache
#
# 适用环境：
#   Windows + Docker Desktop（WSL2 后端）+ NVIDIA 驱动 + NVIDIA Container Toolkit
#   请在 Docke Desktop 已启动的情况下运行；首次构建需要容器能访问 GitHub 和 apt 源
#
# 重要提醒（务必阅读）：
#   * 以后重启/更换容器一律用 docker stop 正常停止，不要 docker rm -f。
#     NodeODM 只在“每小时整点”和“正常关闭”时把任务表写回 tasks.json，
#     强杀会导致任务表与现实目录不一致，下次启动可能连带删除其他任务目录。
#   * 如果 odm_cache 里已有任务，重启前先确认 tasks.json 中没有
#     “登记存在、目录已缺失”的条目（可先调 GET /task/list 与目录对比）。
#   * 后端 my-nest 的 .env.development 中 ODM_URL 应为 http://127.0.0.1:3050，
#     且 ODM_DATA_DIR 应与本脚本的 $OdmCache 指向同一路径。
# =============================================================================

$ErrorActionPreference = "Stop"

# ---------------------------------------------------------------------------
# 1. 路径与镜像参数（按实际环境修改）
# ---------------------------------------------------------------------------
$ProjectRoot   = "D:\xuexi\nodes\nest\my-nest"                  # my-nest 项目根目录
$OdmCache      = Join-Path $ProjectRoot "uploads\odm_cache"     # 引擎缓存/任务数据目录
$OdmCacheUnix  = $OdmCache -replace '\\', '/'                   # 交给 -v 参数时使用正斜杠
$BaseImage     = "opendronemap/nodeodm:gpu"                     # 官方 GPU 镜像
$BuildImage    = "my-nodeodm:gpu-fix-20261208"                  # 本次产出的修复镜像
$BuildName     = "nodeodm-gpu-build"                            # 临时构建容器名
$RunName       = "nodeodm-gpu"                                  # 生产容器名
$EntwineTarUrl = "https://codeload.github.com/OpenDroneMap/entwine/tar.gz/refs/heads/ODM"

Write-Host "== 0. 检查 Docker =="
docker version --format '{{.Server.Version}}'
New-Item -ItemType Directory -Force -Path $OdmCache | Out-Null

# ---------------------------------------------------------------------------
# 2. 拉取官方 GPU 基础镜像
# ---------------------------------------------------------------------------
Write-Host "== 1. 拉取基础镜像 $BaseImage =="
docker pull $BaseImage

# ---------------------------------------------------------------------------
# 3. 启动临时构建容器
#    注意：这里不需要 --gpus（编译库用不到显卡）；生产容器才需要
# ---------------------------------------------------------------------------
Write-Host "== 2. 启动构建容器 $BuildName =="
docker rm -f $BuildName 2>$null | Out-Null
docker run -d --name $BuildName $BaseImage --max-concurrency 4

# ---------------------------------------------------------------------------
# 4. 补丁 A：Obj2Tiles 输出改为 Z-up
#    原因：Cesium 使用 OGC Z-up 约定，Obj2Tiles 默认 Y-up，不补丁模型会侧躺
# ---------------------------------------------------------------------------
Write-Host "== 3. 应用 Obj2Tiles -t 补丁 =="
docker exec $BuildName sh -c 'sed -i ''s/--alt {alt} /--alt {alt} -t /g'' /code/opendm/ogctiles.py'
docker exec $BuildName sh -c 'grep -n "Obj2Tiles" /code/opendm/ogctiles.py'

# ---------------------------------------------------------------------------
# 5. 安装编译工具
#    镜像内已有 PDAL 2.9 的头文件和库（/code/SuperBuild/install），不需要重装 PDAL
# ---------------------------------------------------------------------------
Write-Host "== 4. 安装 cmake/g++/make =="
docker exec $BuildName sh -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cmake g++ make'

# ---------------------------------------------------------------------------
# 6. 下载 entwine ODM 分支源码
#    这里用 tarball 而不是 git clone：容器里 apt 装 git 偶尔会因镜像源失败
# ---------------------------------------------------------------------------
Write-Host "== 5. 下载 entwine 源码（ODM 分支） =="
docker exec $BuildName sh -c "rm -rf /tmp/entwine-src /tmp/entwine.tar.gz && curl -sL -o /tmp/entwine.tar.gz $EntwineTarUrl && mkdir -p /tmp/entwine-src && tar xzf /tmp/entwine.tar.gz -C /tmp/entwine-src --strip-components=1 && ls /tmp/entwine-src"

# ---------------------------------------------------------------------------
# 7. 补丁 B：修复 entwine convert（本次核心）
#    错误代码：std::make_shared<arbiter::Arbiter>(config)
#       config 是 nlohmann json 对象，而 Arbiter 构造函数只接受字符串，
#       隐式转换会在构造函数第一个初始化项抛 type_error.302
#    正确代码：std::make_shared<arbiter::Arbiter>(config.value("arbiter", json()).dump())
#       —— 与上游 2.1.0 及 config::getArbiter() 的写法一致
# ---------------------------------------------------------------------------
Write-Host "== 6. 应用 entwine convert 修复补丁 =="
docker exec $BuildName sh -c 'cd /tmp/entwine-src && sed -i ''s/std::make_shared<arbiter::Arbiter>(config)/std::make_shared<arbiter::Arbiter>(config.value("arbiter", json()).dump())/'' entwine/formats/cesium/tileset.cpp && grep -n "arbiter::Arbiter>" entwine/formats/cesium/tileset.cpp'

# ---------------------------------------------------------------------------
# 8. 编译（Release，只编译库和应用；18 核约 1 分钟，笔记本 CPU 约 3~8 分钟）
# ---------------------------------------------------------------------------
Write-Host "== 7. 编译 entwine =="
docker exec $BuildName sh -c 'cd /tmp/entwine-src && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DWITH_TESTS=OFF -DWITH_ZSTD=OFF -DWITH_CURL=OFF -DWITH_OPENSSL=OFF -DCMAKE_PREFIX_PATH=/code/SuperBuild/install -DCMAKE_INSTALL_PREFIX=/tmp/entwine-install && cmake --build build -j$(nproc) && ls -la build/libentwine.so.3.1.0'

# ---------------------------------------------------------------------------
# 9. 用修复后的库替换镜像自带库
# ---------------------------------------------------------------------------
Write-Host "== 8. 替换 libentwine =="
docker exec $BuildName sh -c 'cp /tmp/entwine-src/build/libentwine.so.3.1.0 /code/SuperBuild/install/lib/libentwine.so.3.1.0 && ls -la /code/SuperBuild/install/lib/libentwine.so.3.1.0'

# ---------------------------------------------------------------------------
# 10. 快速验证
#     期望输出：Could not read file .../ept.json
#     如果仍然出现 type_error.302，说明替换或编译有问题
# ---------------------------------------------------------------------------
Write-Host "== 9. 验证修复（不存在的输入应报文件错误） =="
docker exec $BuildName sh -c 'entwine convert -i /tmp/definitely-not-exist -o /tmp/pc-check 2>&1 | head -3 || true'

# ---------------------------------------------------------------------------
# 11. 停止构建容器并提交镜像
#     提交后的镜像带两个补丁，以后只需 docker run 这个镜像即可
# ---------------------------------------------------------------------------
Write-Host "== 10. 提交镜像 $BuildImage =="
docker stop $BuildName | Out-Null
docker commit $BuildName $BuildImage
docker rm $BuildName | Out-Null
docker images $BuildImage

# ---------------------------------------------------------------------------
# 12. 启动生产容器
#     - --gpus all        : 使用 3060（需 NVIDIA Container Toolkit 正确配置）
#     - -p 3050:3000      : 容器内 3000 映射到宿主机 3050，与 my-nest 的 ODM_URL 对应
#     - -v ...:/var/www/data : 必须与后端 ODM_DATA_DIR 指向同一宿主机目录
#     - --shm-size=4g     : 防止原生程序因 /dev/shm 过小崩溃
#     - --restart=always  : 开机自动拉起（Docker Desktop 启动后）
#     如已有同名容器，先 docker stop nodeodm-gpu（不要 rm -f），再删除
# ---------------------------------------------------------------------------
Write-Host "== 11. 启动生产容器 $RunName =="
$existing = docker ps -a --filter "name=$RunName" --format "{{.Names}}"
if ($existing) {
    Write-Host "检测到已有容器 $RunName，先正常停止并移除（数据在宿主机目录，不受影响）"
    docker stop $RunName | Out-Null
    docker rm $RunName | Out-Null
}
docker run -d --name $RunName `
    --gpus all `
    -p 3050:3000 `
    -v "${OdmCacheUnix}:/var/www/data" `
    --shm-size=4g `
    --restart=always `
    $BuildImage --max-concurrency 4

# ---------------------------------------------------------------------------
# 13. 健康检查
# ---------------------------------------------------------------------------
Write-Host "== 12. 健康检查 =="
Start-Sleep -Seconds 8
Invoke-RestMethod http://127.0.0.1:3050/info | ConvertTo-Json -Depth 3

Write-Host ""
Write-Host "全部完成。"
Write-Host "- 后端 .env.development: ODM_URL=http://127.0.0.1:3050"
Write-Host "- 数据目录: $OdmCache （与 ODM_DATA_DIR 一致）"
Write-Host "- 之后在页面重新上传一次照片，确认 3d_tiles/pointcloud/tileset.json 存在"
Write-Host "- 记住：以后停容器用 docker stop，不要用 docker rm -f"
