"""
天地图 18 级瓦片离线 Real-ESRGAN 超分 + 切 19/20 级脚本（支持跨区域无接缝 & 断点续跑）

用法示例:
  1. 本机 Intel Arc 核显测试（稳妥参数）:
     python scripts/sr-tiles/sr_build.py --zone south-station --tile 64 --jobs 1:1:1

  2. 家里 RTX 3060 12G 满血切太原主城六区（支持 Ctrl+C 中断后重跑断点续传）:
     python scripts/sr-tiles/sr_build.py --zone taiyuan-metro --tile 256 --jobs 2:4:2 --only-z19

  3. 任意自定义经纬度范围（west,south,east,north）:
     python scripts/sr-tiles/sr_build.py --id my-zone --name 自定义区 --bbox 112.54,37.81,112.58,37.83 --tile 256 --jobs 2:4:2

环境变量:
  SR_DATA_DIR  瓦片与 realesrgan 存放目录（默认 d:\\xuexi\\sr-test）
  TDT_KEY      天地图浏览器端 Key
"""
import argparse
import json
import math
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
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


def lonlat_to_tile(lon: float, lat: float, z: int):
    n = 1 << z
    x = int((lon + 180.0) / 360.0 * n)
    lat_rad = math.radians(lat)
    y = int((1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n)
    return x, y


def tile_to_lonlat(x: int, y: int, z: int):
    n = 1 << z
    lon = x / n * 360.0 - 180.0
    lat_rad = math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / n)))
    lat = math.degrees(lat_rad)
    return lon, lat


def download_tile(x: int, y: int, z: int, out_path: Path, tdt_key: str) -> bool:
    if out_path.exists() and out_path.stat().st_size > 200:
        return True
    out_path.parent.mkdir(parents=True, exist_ok=True)
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": "http://localhost:5173/",
    }
    for attempt in range(4):
        sub = (x + y + attempt) % 8
        url = (
            f"https://t{sub}.tianditu.gov.cn/img_w/wmts"
            f"?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=img&STYLE=default"
            f"&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={tdt_key}"
        )
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=15) as resp:
                data = resp.read()
                if len(data) < 200:
                    raise RuntimeError("tile too small")
                out_path.write_bytes(data)
                return True
        except Exception:
            time.sleep(0.3 * (attempt + 1))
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


def build_padded_tile(raw_dir: Path, tx: int, ty: int, z: int, tdt_key: str) -> Image.Image:
    # 3x3 邻域拼出含 PAD=16px 外圈的 288x288 输入，确保与相邻瓦片像素级连续
    size = 256 + PAD * 2
    canvas = Image.new("RGB", (size, size))
    for oy in (-1, 0, 1):
        for ox in (-1, 0, 1):
            ntx, nty = tx + ox, ty + oy
            fp = raw_dir / f"{z}_{ntx}_{nty}.img"
            if not download_tile(ntx, nty, z, fp, tdt_key):
                if ox == 0 and oy == 0:
                    raise RuntimeError(f"无法下载中心瓦片 {z}/{ntx}/{nty}")
                continue
            im = Image.open(fp).convert("RGB")
            src_x0 = 256 - PAD if ox == -1 else 0
            src_x1 = PAD if ox == 1 else 256
            src_y0 = 256 - PAD if oy == -1 else 0
            src_y1 = PAD if oy == 1 else 256
            dst_x = 0 if ox == -1 else (PAD if ox == 0 else PAD + 256)
            dst_y = 0 if oy == -1 else (PAD if oy == 0 else PAD + 256)
            canvas.paste(im.crop((src_x0, src_y0, src_x1, src_y1)), (dst_x, dst_y))
    return canvas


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
    parser = argparse.ArgumentParser(description="天地图瓦片离线 Real-ESRGAN 超分与切片（支持断点续跑）")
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
    parser.add_argument("--only-z19", action="store_true", help="仅切 19 级（省 75% 磁盘和小文件数）")
    parser.add_argument("--force", action="store_true", help="忽略断点续跑缓存，强制重算")
    parser.add_argument("--tdt-key", default=DEFAULT_TDT_KEY)
    args = parser.parse_args()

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
    print(
        f"[{zone_name}] ({zone_id}) z={z} x=[{x0}..{x1}] y=[{y0}..{y1}] "
        f"共 {cols}x{rows}={total} 张 (only_z19={args.only_z19}, tile={args.tile}, jobs={args.jobs})",
        flush=True,
    )

    tmp_in = data_dir / f"_tmp_{zone_id}_in.png"
    tmp_out = data_dir / f"_tmp_{zone_id}_out.png"
    t_start = time.time()
    skipped = 0
    done = 0

    for ry, ty in enumerate(range(y0, y1 + 1)):
        for rx, tx in enumerate(range(x0, x1 + 1)):
            idx = ry * cols + rx + 1
            if not args.force and outputs_exist(tiles_out, tx, ty, args.only_z19):
                skipped += 1
                continue

            padded = build_padded_tile(raw_dir, tx, ty, z, args.tdt_key)
            padded.save(tmp_in)

            ok = False
            for retry in range(2):
                cmd = [
                    str(exe_path),
                    "-i", str(tmp_in),
                    "-o", str(tmp_out),
                    "-m", str(model_dir),
                    "-n", args.model,
                    "-s", "4",
                    "-g", str(args.gpu),
                    "-t", str(args.tile),
                    "-j", args.jobs,
                    "-f", "png",
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True)
                if proc.returncode == 0 and tmp_out.exists():
                    out_img = Image.open(tmp_out).convert("RGB")
                    if sum(ImageStat.Stat(out_img).mean) / 3.0 > 1.0:
                        core_x4 = out_img.crop((PAD * 4, PAD * 4, PAD * 4 + 1024, PAD * 4 + 1024))
                        core_x2 = core_x4.resize((512, 512), Image.Resampling.LANCZOS)
                        for dy in range(2):
                            for dx in range(2):
                                out_p = tiles_out / "19" / str(tx * 2 + dx) / f"{ty * 2 + dy}.jpg"
                                out_p.parent.mkdir(parents=True, exist_ok=True)
                                core_x2.crop((dx * 256, dy * 256, (dx + 1) * 256, (dy + 1) * 256)).save(
                                    out_p, "JPEG", quality=92
                                )
                        if not args.only_z19:
                            for dy in range(4):
                                for dx in range(4):
                                    out_p = tiles_out / "20" / str(tx * 4 + dx) / f"{ty * 4 + dy}.jpg"
                                    out_p.parent.mkdir(parents=True, exist_ok=True)
                                    core_x4.crop((dx * 256, dy * 256, (dx + 1) * 256, (dy + 1) * 256)).save(
                                        out_p, "JPEG", quality=90
                                    )
                        ok = True
                        break
                    else:
                        print(f"  WARN {idx}/{total} black output (retry {retry+1}), try smaller --tile", flush=True)
            if not ok:
                tmp_in.unlink(missing_ok=True)
                tmp_out.unlink(missing_ok=True)
                raise SystemExit(f"ERROR: tile {z}/{tx}/{ty} failed!")

            done += 1
            if done == 1 or done % 10 == 0 or idx == total:
                elapsed = time.time() - t_start
                avg = elapsed / done
                eta = avg * (total - skipped - done)
                print(
                    f"  [{idx}/{total}] 新完成 {done} 跳过 {skipped} | "
                    f"{avg:.2f}s/张 | 预计剩余 {eta/60:.1f} 分钟",
                    flush=True,
                )

    tmp_in.unlink(missing_ok=True)
    tmp_out.unlink(missing_ok=True)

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
