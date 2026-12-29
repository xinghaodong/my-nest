import * as path from 'path';
import * as fs from 'fs';
import { fromFile, GeoTIFF, GeoTIFFImage } from 'geotiff';

const DEFAULT_DEM_PATH = 'd:\\xuexi\\go\\shanxi-dem\\shanxi_12.5m_4326.tif';

/**
 * 轻量窗口化 DEM 采样器（复用 my-nest 已有 geotiff 库）
 * 每次仅读取目标像元所在的 1×1 窗口，内存占用极小，适合直接采样 1GB 级山体 DEM
 */
export class ShanxiDemSampler {
    private tiff: GeoTIFF | null = null;
    private image: GeoTIFFImage | null = null;
    private bbox: [number, number, number, number] | null = null;
    private width = 0;
    private height = 0;
    private resX = 0;
    private resY = 0;
    private nodata: number | null = null;
    public readonly demPath: string;

    constructor(demPath?: string) {
        this.demPath = demPath || process.env.SHANXI_DEM_PATH || DEFAULT_DEM_PATH;
    }

    get exists(): boolean {
        return fs.existsSync(this.demPath);
    }

    async init(): Promise<boolean> {
        if (this.image) return true;
        if (!this.exists) return false;

        this.tiff = await fromFile(this.demPath);
        this.image = await this.tiff.getImage();
        const rawBbox = this.image.getBoundingBox();
        this.bbox = [rawBbox[0], rawBbox[1], rawBbox[2], rawBbox[3]];
        this.width = this.image.getWidth();
        this.height = this.image.getHeight();
        const [rx, ry] = this.image.getResolution();
        this.resX = Math.abs(rx);
        this.resY = Math.abs(ry);
        const nd = this.image.getGDALNoData();
        this.nodata = nd !== null && nd !== undefined ? Number(nd) : null;
        return true;
    }

    /**
     * 采样 WGS84 (lon, lat) 对应的地面正高 ASL（米）；越界或 NoData 返回 null
     */
    async sampleAsl(lon: number, lat: number): Promise<number | null> {
        if (!this.image) {
            const ok = await this.init();
            if (!ok) return null;
        }
        const [minLon, minLat, maxLon, maxLat] = this.bbox!;
        if (lon < minLon || lon > maxLon || lat < minLat || lat > maxLat) {
            return null;
        }

        const px = Math.min(this.width - 1, Math.max(0, Math.floor((lon - minLon) / this.resX)));
        const py = Math.min(this.height - 1, Math.max(0, Math.floor((maxLat - lat) / this.resY)));

        const rasters = await this.image!.readRasters({
            window: [px, py, px + 1, py + 1],
            samples: [0],
        });
        const band = rasters[0] as ArrayLike<number>;
        const val = Number(band?.[0]);
        if (!Number.isFinite(val)) return null;
        if (this.nodata !== null && Math.abs(val - this.nodata) < 1e-3) return null;
        if (val < -500 || val > 9000) return null;

        return Number(val.toFixed(2));
    }

    async close(): Promise<void> {
        // geotiff v3 FileSource 会自动随 GC 释放，这里清理引用即可
        this.image = null;
        this.tiff = null;
    }
}

export function resolveDefaultDemPath(): string {
    return path.resolve(process.env.SHANXI_DEM_PATH || DEFAULT_DEM_PATH);
}
