"""
天地图 18 级瓦片离线 Real-ESRGAN 超分 + 切 19/20 级脚本（PyTorch FP16 + True Batching + 零 PNG 落盘）

特点（相对 ncnn-vulkan 版）:
  - 使用 PyTorch + spandrel 直接加载 RealESRGAN_x4plus.pth，免装 basicsr
  - RTX 3060 / 4090 上默认启用 FP16 + True Batching（batch=8/16 并行推理）
  - 全链路内存/显存直通：拼图 -> Tensor -> GPU 推理 -> GPU 裁边缩放 -> 传回 uint8 -> 原子写 JPEG
  - 复用 sr_build.py 的坐标计算、预设区域、并发预下载与索引格式，支持断点续跑和跨区域无接缝

用法示例（在 E:\\sr-data\\.venv 激活或指定其 python.exe 下）:
  E:\\sr-data\\.venv\\Scripts\\python.exe scripts/sr-tiles/sr_build_torch.py ^
    --zone taiyuan-core --data-dir E:\\sr-data --batch-size 16 --download-workers 12 --only-z19

环境变量:
  SR_DATA_DIR  瓦片与 models 目录（默认 d:\\xuexi\\sr-test）
  TDT_KEY      天地图浏览器端 Key
"""
import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import List

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image
from spandrel import ImageModelDescriptor, ModelLoader

# 复用同目录 sr_build.py 中的纯工具函数，避免重复实现坐标与下载逻辑
_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

from sr_build import (  # noqa: E402
    DEFAULT_DATA_DIR,
    DEFAULT_TDT_KEY,
    PAD,
    PRESET_ZONES,
    KeyRing,
    TileCoord,
    chunked,
    outputs_exist,
    parse_tdt_keys,
    prefetch_raw_tiles,
    raw_tile_path,
    resolve_tile_range,
    save_jpeg_atomic,
    tile_to_lonlat,
)


def build_padded_array(raw_dir: Path, tx: int, ty: int, z: int) -> np.ndarray:
    """从本地已缓存 3x3 邻域拼出含 PAD=16px 外圈的 (288, 288, 3) uint8 数组（零中间 PNG 落盘）。"""
    size = 256 + PAD * 2
    canvas = np.zeros((size, size, 3), dtype=np.uint8)
    for oy in (-1, 0, 1):
        for ox in (-1, 0, 1):
            fp = raw_tile_path(raw_dir, z, tx + ox, ty + oy)
            if not fp.exists() or fp.stat().st_size <= 200:
                if ox == 0 and oy == 0:
                    raise RuntimeError(f"缺少中心瓦片缓存 {z}/{tx}/{ty}")
                continue
            with Image.open(fp) as raw_im:
                arr = np.asarray(raw_im.convert("RGB"), dtype=np.uint8)
            src_x0 = 256 - PAD if ox == -1 else 0
            src_x1 = PAD if ox == 1 else 256
            src_y0 = 256 - PAD if oy == -1 else 0
            src_y1 = PAD if oy == 1 else 256
            dst_x = 0 if ox == -1 else (PAD if ox == 0 else PAD + 256)
            dst_y = 0 if oy == -1 else (PAD if oy == 0 else PAD + 256)
            h = src_y1 - src_y0
            w = src_x1 - src_x0
            canvas[dst_y : dst_y + h, dst_x : dst_x + w] = arr[src_y0:src_y1, src_x0:src_x1]
    return canvas


def save_tile_from_arrays(
    z19_arr: np.ndarray,
    z20_arr: np.ndarray | None,
    tiles_out: Path,
    tx: int,
    ty: int,
    only_z19: bool,
) -> None:
    """将单张瓦片的 (512,512,3) uint8（及可选 (1024,1024,3)）原子切片保存为 JPEG。"""
    img19 = Image.fromarray(z19_arr, mode="RGB")
    for dy in range(2):
        for dx in range(2):
            out_p = tiles_out / "19" / str(tx * 2 + dx) / f"{ty * 2 + dy}.jpg"
            save_jpeg_atomic(
                img19.crop((dx * 256, dy * 256, (dx + 1) * 256, (dy + 1) * 256)),
                out_p,
                quality=92,
            )
    if not only_z19 and z20_arr is not None:
        img20 = Image.fromarray(z20_arr, mode="RGB")
        for dy in range(4):
            for dx in range(4):
                out_p = tiles_out / "20" / str(tx * 4 + dx) / f"{ty * 4 + dy}.jpg"
                save_jpeg_atomic(
                    img20.crop((dx * 256, dy * 256, (dx + 1) * 256, (dy + 1) * 256)),
                    out_p,
                    quality=90,
                )


def load_sr_model(model_path: Path, device: torch.device, use_fp16: bool) -> torch.nn.Module:
    descriptor = ModelLoader(device=device).load_from_file(str(model_path))
    if not isinstance(descriptor, ImageModelDescriptor):
        raise SystemExit(f"不支持的模型类型: {type(descriptor)}")
    if descriptor.scale != 4:
        raise SystemExit(f"期望 4x 超分模型，实际 scale={descriptor.scale}")
    model = descriptor.model.eval().to(device)
    if use_fp16:
        model = model.half()
    return model


def infer_batch(
    model: torch.nn.Module,
    batch_np: np.ndarray,
    device: torch.device,
    use_fp16: bool,
    only_z19: bool,
) -> tuple[np.ndarray, np.ndarray | None]:
    """执行一次真正的 GPU Batch 推理，并在显存内完成裁边、clamp、缩放与 uint8 量化。"""
    dtype = torch.float16 if use_fp16 else torch.float32
    x = torch.from_numpy(batch_np).to(device=device, non_blocking=True)
    x = x.permute(0, 3, 1, 2).contiguous().to(dtype=dtype).div_(255.0)

    with torch.inference_mode():
        out = model(x)
        p4 = PAD * 4
        core = out[:, :, p4 : p4 + 1024, p4 : p4 + 1024].clamp_(0.0, 1.0)
        z19_t = F.interpolate(
            core.float(), size=(512, 512), mode="bicubic", align_corners=False, antialias=True
        ).clamp_(0.0, 1.0)
        z19_u8 = z19_t.mul_(255.0).round_().to(torch.uint8).permute(0, 2, 3, 1).contiguous()
        if only_z19:
            return z19_u8.cpu().numpy(), None
        z20_u8 = core.mul_(255.0).round_().to(torch.uint8).permute(0, 2, 3, 1).contiguous()
        return z19_u8.cpu().numpy(), z20_u8.cpu().numpy()


def main():
    parser = argparse.ArgumentParser(description="天地图瓦片离线 Real-ESRGAN 超分（PyTorch FP16 Batch 版）")
    parser.add_argument("--zone", help=f"预设区域: {', '.join(PRESET_ZONES)}")
    parser.add_argument("--bbox", help="自定义经纬度框: west,south,east,north")
    parser.add_argument("--id", help="区域 ID（写入 meta.json / PostGIS）")
    parser.add_argument("--name", help="区域显示名称")
    parser.add_argument("--base-zoom", type=int, default=18)
    parser.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR))
    parser.add_argument("--model-path", help="RealESRGAN_x4plus.pth 路径（默认 <data-dir>/models/RealESRGAN_x4plus.pth）")
    parser.add_argument("--model-name", default="realesrgan-x4plus-torch-fp16", help="写入 meta.json 的模型标识")
    parser.add_argument("--gpu", type=int, default=0)
    parser.add_argument("--batch-size", type=int, default=8, help="GPU 真并行 batch 大小（3060 12G 建议 8 或 16）")
    parser.add_argument("--prefetch-chunk", type=int, default=64, help="每次并发预下载的瓦片批大小")
    parser.add_argument("--download-workers", type=int, default=4, help="天地图 z18 并发预下载线程数（建议 4，避免触发限流）")
    parser.add_argument("--fp32", action="store_true", help="禁用 FP16，强制使用 FP32")
    parser.add_argument("--only-z19", action="store_true", help="仅切 19 级（省 75% 磁盘和小文件数）")
    parser.add_argument("--force", action="store_true", help="忽略断点续跑缓存，强制重算")
    parser.add_argument("--tdt-key", default=DEFAULT_TDT_KEY)
    parser.add_argument("--tdt-keys", help="多个天地图浏览器端 Key，逗号分隔轮询（也可通过环境变量 TDT_KEYS 传入）")
    args = parser.parse_args()
    key_ring = KeyRing(parse_tdt_keys(args.tdt_key, args.tdt_keys))

    if not torch.cuda.is_available():
        raise SystemExit("未检测到可用 CUDA GPU，请确认在已安装 CUDA 版 PyTorch 的环境中运行。")
    if args.batch_size < 1:
        raise SystemExit("--batch-size 必须 >= 1")
    if args.prefetch_chunk < args.batch_size:
        args.prefetch_chunk = args.batch_size

    data_dir = Path(args.data_dir)
    raw_dir = data_dir / "tiles_z18"
    tiles_out = data_dir / "tiles"
    model_path = Path(args.model_path) if args.model_path else (data_dir / "models" / "RealESRGAN_x4plus.pth")
    if not model_path.exists():
        raise SystemExit(
            f"未找到权重 {model_path}\n"
            "请下载: https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth"
        )

    device = torch.device(f"cuda:{args.gpu}")
    use_fp16 = not args.fp32
    torch.backends.cudnn.benchmark = True
    torch.cuda.set_device(device)
    gpu_name = torch.cuda.get_device_name(device)

    zone_id, zone_name, x0, x1, y0, y1 = resolve_tile_range(args)
    z = args.base_zoom
    cols = x1 - x0 + 1
    rows = y1 - y0 + 1
    total = cols * rows
    west, north = tile_to_lonlat(x0, y0, z)
    east, south = tile_to_lonlat(x1 + 1, y1 + 1, z)

    pending: List[TileCoord] = []
    skipped = 0
    for ty in range(y0, y1 + 1):
        for tx in range(x0, x1 + 1):
            if not args.force and outputs_exist(tiles_out, tx, ty, args.only_z19):
                skipped += 1
            else:
                pending.append((tx, ty))

    print(
        f"[{zone_name}] ({zone_id}) GPU={gpu_name} | prec={'FP16' if use_fp16 else 'FP32'} | "
        f"z={z} x=[{x0}..{x1}] y=[{y0}..{y1}] 共 {cols}x{rows}={total} 张 | 待处理 {len(pending)} 跳过 {skipped} "
        f"(only_z19={args.only_z19}, batch={args.batch_size}, prefetch={args.prefetch_chunk}, dl_workers={args.download_workers})",
        flush=True,
    )

    t_load0 = time.time()
    model = load_sr_model(model_path, device, use_fp16)
    print(f"模型加载完成 ({time.time() - t_load0:.2f}s): {model_path}", flush=True)

    chunks = list(chunked(pending, args.prefetch_chunk))
    io_workers = min(8, os.cpu_count() or 4)
    t_start = time.time()
    done = 0

    if chunks:
        with ThreadPoolExecutor(max_workers=1) as prefetch_pool, ThreadPoolExecutor(max_workers=io_workers) as io_pool:
            next_dl_future = prefetch_pool.submit(
                prefetch_raw_tiles, raw_dir, chunks[0], z, key_ring, args.download_workers
            )

            for c_idx, chunk in enumerate(chunks):
                dl_wait_t0 = time.time()
                dl_stats = next_dl_future.result()
                dl_wait = time.time() - dl_wait_t0

                if dl_stats["failed_centers"] or dl_stats["failed_neighbors"]:
                    sample = ", ".join(f"{z}/{x}/{y}" for x, y in dl_stats["failed_centers"][:5])
                    raise SystemExit(
                        f"ERROR: 瓦片下载未完整（中心失败 {len(dl_stats['failed_centers'])} 张，"
                        f"邻域失败 {dl_stats['failed_neighbors']} 张，已停止以避免 16px 黑边伪影）"
                        + (f" 示例: {sample}" if sample else "")
                    )

                if c_idx + 1 < len(chunks):
                    next_dl_future = prefetch_pool.submit(
                        prefetch_raw_tiles, raw_dir, chunks[c_idx + 1], z, key_ring, args.download_workers
                    )

                prep_sec = 0.0
                gpu_sec = 0.0
                save_sec = 0.0
                save_futures = []

                for sub_batch in chunked(chunk, args.batch_size):
                    t_prep = time.time()
                    arrays = list(io_pool.map(lambda c: build_padded_array(raw_dir, c[0], c[1], z), sub_batch))
                    batch_np = np.stack(arrays, axis=0)
                    prep_sec += time.time() - t_prep

                    t_gpu = time.time()
                    z19_out, z20_out = infer_batch(model, batch_np, device, use_fp16, args.only_z19)
                    gpu_sec += time.time() - t_gpu

                    t_sv = time.time()
                    for i, (tx, ty) in enumerate(sub_batch):
                        z20_i = None if z20_out is None else z20_out[i]
                        save_futures.append(
                            io_pool.submit(
                                save_tile_from_arrays, z19_out[i], z20_i, tiles_out, tx, ty, args.only_z19
                            )
                        )
                    save_sec += time.time() - t_sv

                t_drain = time.time()
                for fut in as_completed(save_futures):
                    fut.result()
                save_sec += time.time() - t_drain

                done += len(chunk)
                elapsed = time.time() - t_start
                avg = elapsed / done
                rate = done / elapsed if elapsed > 0 else 0.0
                remaining = len(pending) - done
                eta_min = (avg * remaining) / 60.0
                peak_mb = torch.cuda.max_memory_allocated(device) / (1024 * 1024)
                print(
                    f"  [chunk {c_idx + 1}/{len(chunks)}] 完成 {done}/{len(pending)} (跳过 {skipped}) | "
                    f"dl等 {dl_wait:.1f}s ({dl_stats['downloaded']}/{dl_stats['missing']}) "
                    f"拼 {prep_sec:.1f}s GPU {gpu_sec:.1f}s 写 {save_sec:.1f}s | "
                    f"VRAM峰 {peak_mb:.0f}MB | 均值 {avg:.2f}s/张 ({rate:.2f} 张/s) | 剩余 {eta_min:.1f}m",
                    flush=True,
                )

    zone_meta = {
        "id": zone_id,
        "name": zone_name,
        "center": {"lon": round((west + east) / 2, 7), "lat": round((south + north) / 2, 7)},
        "baseZoom": z,
        "minZoom": 19,
        "maxZoom": 19 if args.only_z19 else 20,
        "tileRange": {"x0": x0, "x1": x1, "y0": y0, "y1": y1},
        "bounds": {"west": west, "south": south, "east": east, "north": north},
        "counts": {"z18": total, "z19": total * 4, "z20": 0 if args.only_z19 else total * 16},
        "model": args.model_name,
        "elapsedSec": round(time.time() - t_start, 1),
    }

    meta_path = data_dir / "meta.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
    zones = meta.get("zones") if isinstance(meta.get("zones"), list) else []
    zones = [it for it in zones if it.get("id") != zone_id]
    zones.append(zone_meta)
    meta["zones"] = zones
    meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    print(f"DONE! 新增 {done} 张，跳过 {skipped} 张，总耗时 {zone_meta['elapsedSec']}s", flush=True)
    print(f"已更新索引: {meta_path}", flush=True)


if __name__ == "__main__":
    main()
