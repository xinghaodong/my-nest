# 离线瓦片超分脚本（Real-ESRGAN）

仅将脚本与 SQL 纳入仓库；`realesrgan/` 可执行程序、模型权重与生成的瓦片图片均由 `.gitignore` 忽略，存放在本地 `SR_DATA_DIR`（默认 `d:\xuexi\sr-test`）。

## 1. 首次准备（新电脑 / 家里 3060）
下载官方绿色包并解压到 `d:\xuexi\sr-test\realesrgan\`（约 43MB，免装 PyTorch/CUDA）：
https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip

确认 Python 已有 Pillow：
```powershell
pip install pillow
```

## 2. 跑超分（天然支持断点续跑，随时 Ctrl+C 下次继续）

```powershell
# 本机 Intel Arc 核显（必须用 -t 64 -j 1:1:1 防 Vulkan -4 黑图）
python scripts/sr-tiles/sr_build.py --zone south-station --tile 64 --jobs 1:1:1
python scripts/sr-tiles/sr_build.py --zone yingze --tile 64 --jobs 1:1:1

# 家里 RTX 3060 12G 推荐满血参数
python scripts/sr-tiles/sr_build.py --zone taiyuan-core --tile 256 --jobs 2:4:2 --only-z19
python scripts/sr-tiles/sr_build.py --zone taiyuan-default --tile 256 --jobs 2:4:2 --only-z19
python scripts/sr-tiles/sr_build.py --zone taiyuan-metro --tile 256 --jobs 2:4:2 --only-z19

# 自定义任意经纬度范围
python scripts/sr-tiles/sr_build.py --id my-area --name 演示区 --bbox 112.54,37.81,112.58,37.83 --tile 256 --jobs 2:4:2
```

## 3. 同步覆盖区元数据到 PostGIS 并启动本地瓦片服务
```powershell
# 将 meta.json 里的覆盖区同步到 ai_route.sr_tile_zones（自动建表，幂等）
node scripts/sr-tiles/sync_zones_to_pg.js

# 启动本地 8091 瓦片静态服务
node scripts/sr-tiles/serve_sr_tiles.js
```

## 4. 太原体积参考（按实测 z19=9.9KB / z20=7.4KB）
- 核心区 `10×10 km`（`taiyuan-core`）：`z19 ≈ 0.26GB`，`z19+z20 ≈ 1.04GB`，3060 约 `30~55min`
- 默认范围 `16.7×18.9 km`（`taiyuan-default`）：`z19 ≈ 0.82GB`，`z19+z20 ≈ 3.29GB`，3060 约 `1.5~3h`
- 主城六区 `20×25 km`（`taiyuan-metro`）：`z19 ≈ 1.30GB`，`z19+z20 ≈ 5.21GB`，3060 约 `2.4~4.8h`
