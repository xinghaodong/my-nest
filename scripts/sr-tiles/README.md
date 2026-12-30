# 离线瓦片超分脚本（Real-ESRGAN）

仅将脚本、SQL 与文档纳入仓库；`realesrgan/` 可执行程序、模型权重与生成的瓦片图片均由 `.gitignore` 忽略，存放在本地 `SR_DATA_DIR`（默认 `d:\xuexi\sr-test`，可自定义任意盘符）。

---

## 0. 核心结论（给新环境接续参考）

- **跑 `sr_build.py` 切超分瓦片零数据库依赖**：不需要 PostgreSQL / PostGIS / MySQL，只需 Python + `Pillow` + `realesrgan-ncnn-vulkan.exe`。切完把 `tiles/` + `meta.json` 拷回有 PostGIS 的电脑，再执行 `sync_zones_to_pg.js` 即可登记覆盖区。
- **跑 `aiRoutePlan` 航线规划页面**才需要 PostgreSQL + PostGIS（与切瓦片是两码事）。
- **天然支持断点续跑与跨区域无接缝**：
  - 输出路径确定（`tiles/19/{x}/{y}.jpg`、`tiles/20/{x}/{y}.jpg`），已存在的瓦片自动跳过，随时 `Ctrl+C` 下次接着跑。
  - 输入每块从 3×3 邻域拼接 `16px` overlap padding，不同时间分批切的相邻区域边缘 100% 无接缝。
- **实测 `z19` vs `z20` 建议**：日常航线规划推荐 **`--only-z19`**（从 `4×` 超分结果 Lanczos 缩回 `2×`，线条最干净、噪点最少，且磁盘占用与小文件数只有 `z19+z20` 的约 1/4）。若需极近距离贴地观察再去掉 `--only-z19` 补 `z20`。
- **实测平均单张体积（JPEG）**：`z18` 原图 `8.6 KB` / `z19`（q92）`9.9 KB` / `z20`（q90）`7.4 KB`。

---

## 1. 首次准备（新电脑 / 家里 RTX 3060）

1. 下载官方绿色包（约 43 MB，免装 PyTorch / CUDA）：
   https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip
   解压到任意盘符目录（例如 `E:\sr-data\realesrgan\` 或默认 `d:\xuexi\sr-test\realesrgan\`）。
2. 安装 Python 依赖：
   ```powershell
   pip install pillow
   ```

---

## 2. 运行命令（支持自定义盘符）

### A. 家里 RTX 3060 12G 推荐（满血加速）
```powershell
# 方式 1：设一次环境变量 SR_DATA_DIR（exe 解压在 E:\sr-data\realesrgan\ 下时无需传 --exe）
$env:SR_DATA_DIR = "E:\sr-data"
python scripts/sr-tiles/sr_build.py --zone taiyuan-default --tile 256 --jobs 2:4:2 --only-z19

# 方式 2：命令行直接指定任意盘符与 exe 路径
python scripts/sr-tiles/sr_build.py `
  --zone taiyuan-metro `
  --data-dir E:\sr-data `
  --exe E:\tools\realesrgan\realesrgan-ncnn-vulkan.exe `
  --tile 256 --jobs 2:4:2 --only-z19
```
> 提示：3060 显存充裕可先试 `--tile 0`（整块推理更快），若异常或报黑图再退回 `--tile 256`。

### B. 本机 Intel Arc 核显（重要兼容参数）
```powershell
# Intel Arc Vulkan 在 -t 128 / -t 256 下会触发 vkQueueSubmit failed -4 输出黑图
# 必须使用 --tile 64 --jobs 1:1:1（已实测稳定无黑图，单张 256->1024 约 8.2s，画质基本一致）
python scripts/sr-tiles/sr_build.py --zone south-station --tile 64 --jobs 1:1:1
python scripts/sr-tiles/sr_build.py --zone yingze --tile 64 --jobs 1:1:1
```

### C. 自定义任意经纬度范围
```powershell
python scripts/sr-tiles/sr_build.py --id my-area --name 演示区 --bbox 112.54,37.81,112.58,37.83 --tile 256 --jobs 2:4:2 --only-z19
```

---

## 3. 预设区域与体积/耗时参考（太原，北纬 ~37.85°）

| `--zone` | 覆盖范围 | 备注 | `z18` 张数 | 仅 `z19` | `z19+z20` | 3060 预计耗时 |
| --- | --- | --- | --- | --- | --- | --- |
| `south-station` | 太原南站 `5×5`（~0.6×0.6km） | 站房/广场小块测试 | 25 | ~1 MB | ~4 MB | ~10 s |
| `yingze` | 迎泽公园 `5×5`（~0.6×0.6km） | 湖面/步道/植被测试 | 25 | ~1 MB | ~4 MB | ~10 s |
| `taiyuan-core` | 核心区 `10×10 km` | 迎泽/长风/亲贤/两站 | ~6,887 | `0.26 GB` | `1.04 GB` | `~29 ~ 57 min` |
| `taiyuan-default` | 默认范围 `16.7×18.9 km` | **1:1 对应 `import-osm-taiyuan.ts` 的 `DEFAULT_BBOX`** | ~21,737 | `0.82 GB` | `3.29 GB` | `~1.5 ~ 3 h` |
| `taiyuan-metro` | 主城六区 `20×25 km` | 含外围片区 | ~34,435 | `1.30 GB` | `5.21 GB` | `~2.4 ~ 4.8 h` |

> **工程建议**：切完数十万个小 `.jpg` 后，拷贝前建议打包为单个 `.mbtiles` 或 `.pmtiles` 文件，避免 Windows NTFS 小文件拷贝/杀软扫描过慢。

---

## 4. 同步覆盖区到 PostGIS 与启动本地预览服务

回到已配置 PostgreSQL + PostGIS（`ai_route` 库）的电脑，把 `tiles/` 与 `meta.json` 放入 `SR_DATA_DIR` 后执行：

```powershell
# 1. 自动创建 sr_tile_zones 表并幂等同步 meta.json 中的覆盖区索引
node scripts/sr-tiles/sync_zones_to_pg.js

# 2. 启动本地 8091 静态瓦片服务（前端 aiRoutePlan 会自动检测并挂载对比开关，<=2000m 高度显示）
node scripts/sr-tiles/serve_sr_tiles.js
```

*(支持环境变量 `SR_DATA_DIR` 和 `SR_PORT`。)*

---

## 5. 进阶路线（双卡 RTX 4090 Windows 服务器 / PyTorch 学习）

后续可在 **Windows + 双卡 4090**（直接装 Python + CUDA PyTorch，无需 WSL/Docker）或家里 3060 上按 3 步升级为实时在线超分服务：
1. **PyTorch FP16**：`FastAPI` + `torch` + `spandrel`（加载 `realesrgan-x4plus` `.pth` 权重 `.cuda().half()`），实现「查磁盘缓存 → 未命中拉 `z18` + padding 推理 → 落盘返回」。
2. **Dynamic Batching / 双卡并行**：并发瓦片凑 `batch=8/16`，或双进程各绑 `CUDA_VISIBLE_DEVICES=0/1`。
3. **TensorRT FP16**：`torch.onnx.export` 导出 ONNX → `trtexec --fp16` 编译 `.engine`（4090 单张可压至 `10~25 ms`）。
