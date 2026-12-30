"""
天地图 18 级瓦片离线 Real-ESRGAN 超分 + 切 19/20 级脚本（批量目录推理 + 并发预下载 + 断点续跑）

用法示例:
  1. 家里 RTX 3060 12G 推荐（批量常驻推理 + 并发预下载，支持 Ctrl+C 中断后断点续跑）:
     python scripts/sr-tiles/sr_build.py --zone taiyuan-default --tile 256 --jobs 2:4:2 --batch-size 64 --download-workers 12 --only-z19

  2. 本机 Intel Arc 核显测试（稳妥参数）:
     python scripts/sr-tiles/sr_build.py --zone south-station --tile 64 --jobs 1:1:1

  3. 任意自定义经纬度范围（west,south,east,north）:
     python scripts/sr-tiles/sr_build.py --id my-zone --name 自定义区 --bbox 112.54,37.81,112.58,37.83 --tile 256 --jobs 2:4:2 --batch-size 64 --download-workers 12 --only-z19

环境变量:
  SR_DATA_DIR  瓦片与 realesrgan 存放目录（默认 d:\\xuexi\\sr-test）
  TDT_KEY      天地图浏览器端 Key
"""
import argparse
import itertools
import json
import math
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Dict, Iterable, List, Set, Tuple
from PIL import Image, ImageStat

DEFAULT_DATA_DIR = Path(os.environ.get("SR_DATA_DIR", r"d:\xuexi\sr-test"))
DEFAULT_TDT_KEY = os.environ.get("TDT_KEY", "ae8fb126683eaf6841ccd6d009cc8cae")

PAD = 16  # 18 级每边 16px overlap padding，跨区域边缘同样 100% 无接缝

# 预设区域 (west, south, east, north)
PRESET_ZONES = {
    "south-station": {
        "name": "太原南站",
        "center": (112.6057655, 37.7916634),
        "half": (2, 2),  # 5x5 (~600m x 600m)
    },
    "yingze": {
        "name": "迎泽公园",
        "center": (112.5565, 37.8570),
        "half": (2, 2),  # 5x5 (~600m x 600m)
    },
    "taiyuan-core": {
        "name": "太原核心区10km",
        "bbox": (112.505, 37.800, 112.620, 37.890),
    },
    "taiyuan-default": {
        "name": "太原默认BBOX",
        "bbox": (112.46, 37.76, 112.65, 37.93),
    },
    "taiyuan-metro": {
        "name": "太原主城六区20x25km",
        "bbox": (112.44, 37.73, 112.67, 37.96),
    },
}

TileCoord = Tuple[int, int]


def lonlat_to_tile(lon: float, lat: float, z: int) -> TileCoord:
    n = 1 << z
    x = int((lon + 180.0) / 360.0 * n)
    lat_rad = math.radians(lat)
    y = int((1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n)
    return x, y


def tile_to_lonlat(x: int, y: int, z: int) -> Tuple[float, float]:
    n = 1 << z
    lon = x / n * 360.0 - 180.0
    lat_rad = math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / n)))
    lat = math.degrees(lat_rad)
    return lon, lat


def raw_tile_path(raw_dir: Path, z: int, tx: int, ty: int) -> Path:
    return raw_dir / f"{z}_{tx}_{ty}.img"


def parse_tdt_keys(single_key: str, multi_keys: str | None = None) -> List[str]:
    raw = multi_keys or os.environ.get("TDT_KEYS", "") or single_key
    keys = [k.strip() for k in raw.split(",") if k.strip()]
    if not keys:
        raise SystemExit("缺少天地图 Key，请通过 --tdt-key / --tdt-keys 或环境变量 TDT_KEYS 提供")
    return keys


class KeyRing:
    """线程安全的多 Key 轮询与限流熔断器（仅针对 429 停止继续使用该 Key）。"""

    def __init__(self, keys: List[str]):
        self._keys = list(keys)
        self._cycle = itertools.cycle(self._keys)
        self._limited: Set[str] = set()
        self._lock = threading.Lock()

    def next_key(self) -> str | None:
        with self._lock:
            for _ in range(len(self._keys)):
                k = next(self._cycle)
                if k not in self._limited:
                    return k
            return None

    def mark_limited(self, key: str) -> None:
        with self._lock:
            self._limited.add(key)


def download_tile(
    x: int,
    y: int,
    z: int,
    out_path: Path,
    tdt_key: str | KeyRing,
    min_interval_sec: float = 0.0,
) -> bool:
    if out_path.exists() and out_path.stat().st_size > 200:
        return True
    out_path.parent.mkdir(parents=True, exist_ok=True)
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": "http://localhost:5173/",
    }
    tmp_path = out_path.with_name(f"{out_path.name}.tmp")
    ring = tdt_key if isinstance(tdt_key, KeyRing) else KeyRing([tdt_key])
    for attempt in range(4):
        key = ring.next_key()
        if key is None:
            return False
        if min_interval_sec > 0:
            time.sleep(min_interval_sec)
        sub = (x + y + attempt) % 8
        url = (
            f"https://t{sub}.tianditu.gov.cn/img_w/wmts"
            f"?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=img&STYLE=default"
            f"&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={key}"
        )
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=15) as resp:
                data = resp.read()
                if len(data) < 200:
                    raise RuntimeError("tile too small")
                tmp_path.write_bytes(data)
                os.replace(tmp_path, out_path)
                return True
        except urllib.error.HTTPError as exc:
            tmp_path.unlink(missing_ok=True)
            if exc.code in (403, 429):
                ring.mark_limited(key)
                continue
            time.sleep(0.5 * (attempt + 1))
        except Exception:
            tmp_path.unlink(missing_ok=True)
            time.sleep(0.5 * (attempt + 1))
    return False


def outputs_exist(tiles_out: Path, tx: int, ty: int, only_z19: bool) -> bool:
    for dy in range(2):
        for dx in range(2):
            p = tiles_out / "19" / str(tx * 2 + dx) / f"{ty * 2 + dy}.jpg"
            if not p.exists() or p.stat().st_size < 100:
                return False
    if not only_z19:
        for dy in range(4):
            for dx in range(4):
                p = tiles_out / "20" / str(tx * 4 + dx) / f"{ty * 4 + dy}.jpg"
                if not p.exists() or p.stat().st_size < 100:
                    return False
    return True


def prefetch_raw_tiles(
    raw_dir: Path,
    batch_coords: List[TileCoord],
    z: int,
    tdt_key: str | KeyRing,
    workers: int,
    min_interval_sec: float = 0.08,
) -> Dict[str, object]:
    """并发预下载当前批次全部中心瓦片及其 3x3 邻域（自动去重与跳过已缓存文件）。"""
    t0 = time.time()
    needed: Set[TileCoord] = set()
    centers: Set[TileCoord] = set(batch_coords)
    for tx, ty in batch_coords:
        for oy in (-1, 0, 1):
            for ox in (-1, 0, 1):
                needed.add((tx + ox, ty + oy))

    raw_dir.mkdir(parents=True, exist_ok=True)
    missing: List[TileCoord] = []
    for ntx, nty in needed:
        fp = raw_tile_path(raw_dir, z, ntx, nty)
        if not fp.exists() or fp.stat().st_size <= 200:
            missing.append((ntx, nty))

    failed_centers: List[TileCoord] = []
    failed_neighbors = 0
    if missing:
        ring = tdt_key if isinstance(tdt_key, KeyRing) else KeyRing([tdt_key])
        with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            futures = {
                pool.submit(
                    download_tile, ntx, nty, z, raw_tile_path(raw_dir, z, ntx, nty), ring, min_interval_sec
                ): (ntx, nty)
                for ntx, nty in missing
            }
            for fut in as_completed(futures):
                coord = futures[fut]
                if not fut.result():
                    if coord in centers:
                        failed_centers.append(coord)
                    else:
                        failed_neighbors += 1

    return {
        "downloaded": len(missing) - len(failed_centers) - failed_neighbors,
        "missing": len(missing),
        "failed_centers": failed_centers,
        "failed_neighbors": failed_neighbors,
        "elapsed": time.time() - t0,
    }


def write_padded_png(raw_dir: Path, in_dir: Path, tx: int, ty: int, z: int) -> Path:
    """从本地已缓存的 3x3 邻域拼出含 PAD=16px 外圈的 288x288 PNG。"""
    size = 256 + PAD * 2
    canvas = Image.new("RGB", (size, size))
    for oy in (-1, 0, 1):
        for ox in (-1, 0, 1):
            fp = raw_tile_path(raw_dir, z, tx + ox, ty + oy)
            if not fp.exists() or fp.stat().st_size <= 200:
                if ox == 0 and oy == 0:
                    raise RuntimeError(f"缺少中心瓦片缓存 {z}/{tx}/{ty}")
                continue
            with Image.open(fp) as raw_im:
                im = raw_im.convert("RGB")
                src_x0 = 256 - PAD if ox == -1 else 0
                src_x1 = PAD if ox == 1 else 256
                src_y0 = 256 - PAD if oy == -1 else 0
                src_y1 = PAD if oy == 1 else 256
                dst_x = 0 if ox == -1 else (PAD if ox == 0 else PAD + 256)
                dst_y = 0 if oy == -1 else (PAD if oy == 0 else PAD + 256)
                canvas.paste(im.crop((src_x0, src_y0, src_x1, src_y1)), (dst_x, dst_y))
    out_png = in_dir / f"{tx}_{ty}.png"
    canvas.save(out_png, "PNG")
    return out_png


def save_jpeg_atomic(img: Image.Image, out_path: Path, quality: int) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_name(f"{out_path.name}.tmp")
    img.save(tmp_path, "JPEG", quality=quality)
    os.replace(tmp_path, out_path)


def slice_and_save_tile(out_png: Path, tiles_out: Path, tx: int, ty: int, only_z19: bool) -> bool:
    """校验单张超分结果非黑图并原子切出 z19 (及可选 z20) JPEG 瓦片。"""
    if not out_png.exists() or out_png.stat().st_size < 100:
        return False
    with Image.open(out_png) as raw_out:
        out_img = raw_out.convert("RGB")
        if sum(ImageStat.Stat(out_img).mean) / 3.0 <= 1.0:
            return False
        core_x4 = out_img.crop((PAD * 4, PAD * 4, PAD * 4 + 1024, PAD * 4 + 1024))
        core_x2 = core_x4.resize((512, 512), Image.Resampling.LANCZOS)
        for dy in range(2):
            for dx in range(2):
                out_p = tiles_out / "19" / str(tx * 2 + dx) / f"{ty * 2 + dy}.jpg"
                save_jpeg_atomic(
                    core_x2.crop((dx * 256, dy * 256, (dx + 1) * 256, (dy + 1) * 256)),
                    out_p,
                    quality=92,
                )
        if not only_z19:
            for dy in range(4):
                for dx in range(4):
                    out_p = tiles_out / "20" / str(tx * 4 + dx) / f"{ty * 4 + dy}.jpg"
                    save_jpeg_atomic(
                        core_x4.crop((dx * 256, dy * 256, (dx + 1) * 256, (dy + 1) * 256)),
                        out_p,
                        quality=90,
                    )
    return True


def run_realesrgan_batch(
    exe_path: Path,
    model_dir: Path,
    in_dir: Path,
    out_dir: Path,
    model: str,
    gpu: int,
    tile: int,
    jobs: str,
) -> subprocess.CompletedProcess:
    out_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(exe_path),
        "-i", str(in_dir),
        "-o", str(out_dir),
        "-m", str(model_dir),
        "-n", model,
        "-s", "4",
        "-g", str(gpu),
        "-t", str(tile),
        "-j", jobs,
        "-f", "png",
    ]
    return subprocess.run(cmd, capture_output=True, text=True)


def chunked(items: List[TileCoord], size: int) -> Iterable[List[TileCoord]]:
    for i in range(0, len(items), size):
        yield items[i : i + size]


def resolve_tile_range(args):
    z = args.base_zoom
    if args.bbox:
        parts = [float(p.strip()) for p in args.bbox.split(",")]
        if len(parts) != 4:
            raise SystemExit("--bbox 必须是 west,south,east,north")
        west, south, east, north = parts
        x0, y0 = lonlat_to_tile(west, north, z)
        x1, y1 = lonlat_to_tile(east, south, z)
        return args.id or "custom", args.name or "自定义区域", min(x0, x1), max(x0, x1), min(y0, y1), max(y0, y1)

    key = args.zone or "south-station"
    if key not in PRESET_ZONES:
        raise SystemExit(f"未知 --zone: {key}，可选: {', '.join(PRESET_ZONES)}")
    preset = PRESET_ZONES[key]
    if "bbox" in preset:
        west, south, east, north = preset["bbox"]
        x0, y0 = lonlat_to_tile(west, north, z)
        x1, y1 = lonlat_to_tile(east, south, z)
        return args.id or key, args.name or preset["name"], min(x0, x1), max(x0, x1), min(y0, y1), max(y0, y1)
    cx, cy = lonlat_to_tile(preset["center"][0], preset["center"][1], z)
    hx, hy = preset["half"]
    return args.id or key, args.name or preset["name"], cx - hx, cx + hx, cy - hy, cy + hy


def main():
    parser = argparse.ArgumentParser(description="天地图瓦片离线 Real-ESRGAN 批量超分与切片（支持并发预下载 & 断点续跑）")
    parser.add_argument("--zone", help=f"预设区域: {', '.join(PRESET_ZONES)}")
    parser.add_argument("--bbox", help="自定义经纬度框: west,south,east,north")
    parser.add_argument("--id", help="区域 ID（写入 meta.json / PostGIS）")
    parser.add_argument("--name", help="区域显示名称")
    parser.add_argument("--base-zoom", type=int, default=18)
    parser.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR))
    parser.add_argument("--exe", help="realesrgan-ncnn-vulkan.exe 路径")
    parser.add_argument("--model", default="realesrgan-x4plus")
    parser.add_argument("--gpu", type=int, default=0)
    parser.add_argument("--tile", type=int, default=64, help="Intel Arc 建议 64；RTX 3060 建议 256")
    parser.add_argument("--jobs", default="1:1:1", help="Intel Arc 建议 1:1:1；RTX 3060 建议 2:4:2")
    parser.add_argument("--batch-size", type=int, default=64, help="每批目录推理的 z18 瓦片数（一次启动 Vulkan 进程）")
    parser.add_argument("--download-workers", type=int, default=4, help="天地图 z18 并发预下载线程数（建议 4，避免触发限流）")
    parser.add_argument("--only-z19", action="store_true", help="仅切 19 级（省 75% 磁盘和小文件数）")
    parser.add_argument("--force", action="store_true", help="忽略断点续跑缓存，强制重算")
    parser.add_argument("--tdt-key", default=DEFAULT_TDT_KEY)
    parser.add_argument("--tdt-keys", help="多个天地图浏览器端 Key，逗号分隔轮询（也可通过环境变量 TDT_KEYS 传入）")
    args = parser.parse_args()
    key_ring = KeyRing(parse_tdt_keys(args.tdt_key, args.tdt_keys))

    if args.batch_size < 1:
        raise SystemExit("--batch-size 必须 >= 1")
    if args.download_workers < 1:
        raise SystemExit("--download-workers 必须 >= 1")

    data_dir = Path(args.data_dir)
    raw_dir = data_dir / "tiles_z18"
    tiles_out = data_dir / "tiles"
    exe_path = Path(args.exe) if args.exe else (data_dir / "realesrgan" / "realesrgan-ncnn-vulkan.exe")
    model_dir = exe_path.parent / "models"

    if not exe_path.exists():
        raise SystemExit(
            f"未找到 {exe_path}\n"
            f"请下载官方包解压至 {exe_path.parent}:\n"
            f"https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip"
        )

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
        f"[{zone_name}] ({zone_id}) z={z} x=[{x0}..{x1}] y=[{y0}..{y1}] "
        f"共 {cols}x{rows}={total} 张 | 待处理 {len(pending)} 跳过 {skipped} "
        f"(only_z19={args.only_z19}, tile={args.tile}, jobs={args.jobs}, "
        f"batch={args.batch_size}, dl_workers={args.download_workers})",
        flush=True,
    )

    batches = list(chunked(pending, args.batch_size))
    tmp_root = data_dir / f"_batch_tmp_{zone_id}"
    slice_workers = min(8, os.cpu_count() or 4)
    t_start = time.time()
    done = 0

    try:
        if batches:
            with ThreadPoolExecutor(max_workers=1) as prefetch_pool:
                next_dl_future = prefetch_pool.submit(
                    prefetch_raw_tiles, raw_dir, batches[0], z, key_ring, args.download_workers
                )

                for b_idx, batch in enumerate(batches):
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

                    # 当前批次开始拼图和 GPU 推理前，后台并发预下载下一批
                    if b_idx + 1 < len(batches):
                        next_dl_future = prefetch_pool.submit(
                            prefetch_raw_tiles, raw_dir, batches[b_idx + 1], z, key_ring, args.download_workers
                        )

                    shutil.rmtree(tmp_root, ignore_errors=True)
                    in_dir = tmp_root / "in"
                    out_dir = tmp_root / "out"
                    in_dir.mkdir(parents=True, exist_ok=True)
                    out_dir.mkdir(parents=True, exist_ok=True)

                    t_prep = time.time()
                    with ThreadPoolExecutor(max_workers=slice_workers) as io_pool:
                        list(io_pool.map(lambda c: write_padded_png(raw_dir, in_dir, c[0], c[1], z), batch))
                    prep_sec = time.time() - t_prep

                    t_gpu = time.time()
                    proc = run_realesrgan_batch(
                        exe_path, model_dir, in_dir, out_dir, args.model, args.gpu, args.tile, args.jobs
                    )
                    gpu_sec = time.time() - t_gpu
                    if proc.returncode != 0:
                        raise SystemExit(
                            f"ERROR: realesrgan 批处理失败 (batch {b_idx + 1}/{len(batches)}, code={proc.returncode})\n"
                            f"{proc.stderr.strip()}"
                        )

                    t_slice = time.time()
                    failed: List[TileCoord] = []
                    with ThreadPoolExecutor(max_workers=slice_workers) as io_pool:
                        futures = {
                            io_pool.submit(
                                slice_and_save_tile, out_dir / f"{tx}_{ty}.png", tiles_out, tx, ty, args.only_z19
                            ): (tx, ty)
                            for tx, ty in batch
                        }
                        for fut in as_completed(futures):
                            coord = futures[fut]
                            if not fut.result():
                                failed.append(coord)

                    # 对极少数缺失或黑图瓦片做一次单独批量重试
                    if failed:
                        print(f"  WARN batch {b_idx + 1} 有 {len(failed)} 张输出异常/黑图，正在重试...", flush=True)
                        retry_in = tmp_root / "retry_in"
                        retry_out = tmp_root / "retry_out"
                        retry_in.mkdir(parents=True, exist_ok=True)
                        retry_out.mkdir(parents=True, exist_ok=True)
                        for tx, ty in failed:
                            shutil.copy2(in_dir / f"{tx}_{ty}.png", retry_in / f"{tx}_{ty}.png")
                        rproc = run_realesrgan_batch(
                            exe_path, model_dir, retry_in, retry_out, args.model, args.gpu, args.tile, args.jobs
                        )
                        if rproc.returncode != 0:
                            raise SystemExit(f"ERROR: 重试批处理失败: {rproc.stderr.strip()}")
                        still_failed = [
                            (tx, ty)
                            for tx, ty in failed
                            if not slice_and_save_tile(
                                retry_out / f"{tx}_{ty}.png", tiles_out, tx, ty, args.only_z19
                            )
                        ]
                        if still_failed:
                            sample = ", ".join(f"{z}/{x}/{y}" for x, y in still_failed[:5])
                            raise SystemExit(f"ERROR: 重试后仍失败 ({len(still_failed)} 张): {sample}")
                    slice_sec = time.time() - t_slice

                    done += len(batch)
                    elapsed = time.time() - t_start
                    avg = elapsed / done
                    rate = done / elapsed if elapsed > 0 else 0.0
                    remaining = len(pending) - done
                    eta_min = (avg * remaining) / 60.0
                    print(
                        f"  [batch {b_idx + 1}/{len(batches)}] 完成 {done}/{len(pending)} (跳过 {skipped}) | "
                        f"dl等 {dl_wait:.1f}s (拉取 {dl_stats['downloaded']}/{dl_stats['missing']}) "
                        f"拼 {prep_sec:.1f}s GPU {gpu_sec:.1f}s 切 {slice_sec:.1f}s | "
                        f"均值 {avg:.2f}s/张 ({rate:.2f} 张/s) | 预计剩余 {eta_min:.1f} 分钟",
                        flush=True,
                    )
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)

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
        "model": args.model,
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
