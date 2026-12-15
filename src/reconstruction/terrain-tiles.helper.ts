import { Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const GeoTIFF = require('geotiff');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const proj4 = require('proj4');

const execFileAsync = promisify(execFile);
const logger = new Logger('TerrainTilesHelper');
const DEFAULT_CTB_IMAGE = 'tumgis/ctb-quantized-mesh';
const DEFAULT_PREFLIGHT_TTL_MS = 60 * 1000;

export type DemKind = 'dtm' | 'dsm';

export type DockerPreflightCode =
    | 'ok'
    | 'docker_missing'
    | 'daemon_stopped'
    | 'permission_denied'
    | 'image_missing'
    | 'timeout'
    | 'unknown';

export interface DockerTerrainPreflightResult {
    ok: boolean;
    code: DockerPreflightCode;
    reason: string | null;
    ctbImage: string;
    checkedAt: number;
}

const dockerPreflightCache = new Map<string, DockerTerrainPreflightResult>();

function extractExecErrorText(err: any): string {
    return [err?.code, err?.stderr, err?.message, err?.stdout]
        .filter((v) => typeof v === 'string' && v.trim().length > 0)
        .join(' | ');
}

/**
 * 兼容 Windows Docker Desktop 与 Linux Docker Engine 的统一错误分类与中文映射
 */
export function classifyDockerTerrainError(
    err: any,
    ctbImage = DEFAULT_CTB_IMAGE,
): { code: DockerPreflightCode; reason: string } {
    const rawText = extractExecErrorText(err);
    const lower = rawText.toLowerCase();

    if (
        (err?.killed && err?.signal === 'SIGTERM') ||
        err?.code === 'ETIMEDOUT' ||
        lower.includes('timed out')
    ) {
        return {
            code: 'timeout',
            reason: 'Docker 探测或切片命令超时，请检查本机 Docker 服务状态与网络环境',
        };
    }

    if (
        err?.code === 'ENOENT' ||
        lower.includes('command not found') ||
        lower.includes('not recognized as an internal or external command') ||
        lower.includes('executable file not found')
    ) {
        return {
            code: 'docker_missing',
            reason: '未检测到 Docker CLI，请先安装 Docker（Windows 安装 Docker Desktop；Linux 安装 docker-ce）',
        };
    }

    if (
        lower.includes('permission denied') ||
        lower.includes('access is denied') ||
        lower.includes('operation not permitted')
    ) {
        return {
            code: 'permission_denied',
            reason: '当前服务进程无权限访问 Docker（Linux 请将运行用户加入 docker 组或检查 /var/run/docker.sock 权限）',
        };
    }

    if (
        lower.includes('unable to find image') ||
        lower.includes('no such image') ||
        lower.includes('pull access denied') ||
        lower.includes('repository does not exist') ||
        (lower.includes('manifest') && lower.includes('not found'))
    ) {
        return {
            code: 'image_missing',
            reason: `缺少地形切片镜像 ${ctbImage}，请先执行: docker pull ${ctbImage}`,
        };
    }

    if (
        lower.includes('is the docker daemon running') ||
        lower.includes('cannot connect to the docker daemon') ||
        lower.includes('/var/run/docker.sock') ||
        lower.includes('connection refused') ||
        lower.includes('dockerdesktoplinuxengine') ||
        lower.includes('pipe/docker_engine') ||
        lower.includes('dockerdesktop') ||
        lower.includes('error during connect') ||
        lower.includes('the system cannot find the file specified')
    ) {
        return {
            code: 'daemon_stopped',
            reason: 'Docker 服务未启动（Windows 请先打开 Docker Desktop；Linux 请执行 systemctl start docker）',
        };
    }

    const firstLine = (err?.stderr || err?.message || '未知错误')
        .toString()
        .split(/\r?\n/)
        .map((s: string) => s.trim())
        .find(Boolean) || '未知错误';
    return {
        code: 'unknown',
        reason: `Docker 地形切片环境异常: ${firstLine}`,
    };
}

/**
 * 地形切片前预检 Docker 守护进程及 ctb 镜像可用性（支持短时缓存，兼容 Windows / Linux）
 */
export async function checkDockerTerrainEnv(options: {
    ctbImage?: string;
    forceRefresh?: boolean;
    cacheTtlMs?: number;
} = {}): Promise<DockerTerrainPreflightResult> {
    const ctbImage = options.ctbImage || process.env.TERRAIN_CTB_IMAGE || DEFAULT_CTB_IMAGE;
    const ttl = options.cacheTtlMs ?? DEFAULT_PREFLIGHT_TTL_MS;
    const now = Date.now();
    const cached = dockerPreflightCache.get(ctbImage);
    if (!options.forceRefresh && cached && now - cached.checkedAt < ttl) {
        return cached;
    }

    const buildResult = (ok: boolean, code: DockerPreflightCode, reason: string | null): DockerTerrainPreflightResult => {
        const res: DockerTerrainPreflightResult = { ok, code, reason, ctbImage, checkedAt: Date.now() };
        dockerPreflightCache.set(ctbImage, res);
        return res;
    };

    try {
        await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], {
            timeout: 5000,
            maxBuffer: 1024 * 1024,
        });
    } catch (err: any) {
        const classified = classifyDockerTerrainError(err, ctbImage);
        return buildResult(false, classified.code, classified.reason);
    }

    try {
        await execFileAsync('docker', ['image', 'inspect', ctbImage, '--format', '{{.Id}}'], {
            timeout: 5000,
            maxBuffer: 1024 * 1024,
        });
    } catch (err: any) {
        const classified = classifyDockerTerrainError(err, ctbImage);
        if (classified.code === 'unknown') {
            return buildResult(false, 'image_missing', `缺少地形切片镜像 ${ctbImage}，请先执行: docker pull ${ctbImage}`);
        }
        return buildResult(false, classified.code, classified.reason);
    }

    return buildResult(true, 'ok', null);
}

export interface TerrainExtentMeta {
    kind: DemKind;
    /** 对齐 Cesium GeographicTilingScheme 栅格后的安全覆盖范围 [west, south, east, north]（度） */
    bounds: [number, number, number, number];
    /** 原始 DEM 实际地理范围 [west, south, east, north]（度） */
    rawBounds: [number, number, number, number];
    minZoom: number;
    maxZoom: number;
    snapZoom: number;
    meanHeight: number;
    minHeight: number;
    maxHeight: number;
    generatedAt: string;
}

export interface DemSampleResult {
    dtm: number | null;
    dsm: number | null;
    heightAboveGround: number | null;
}

interface CachedDemReader {
    mtimeMs: number;
    tiff: any;
    image: any;
    width: number;
    height: number;
    originX: number;
    originY: number;
    pixelSizeX: number;
    pixelSizeY: number;
    nodata: number | null;
    projDef: string;
    toNative: (lonLat: [number, number]) => [number, number];
}

const MAX_READER_CACHE = 24;
const readerCache = new Map<string, CachedDemReader>();

function isValidElevation(val: number, nodata: number | null): boolean {
    if (!Number.isFinite(val)) return false;
    if (nodata !== null && Math.abs(val - nodata) <= 1e-3) return false;
    // 地球常规航测海拔兜底过滤 (-500m ~ 9000m)
    return val > -500 && val < 9000;
}

/**
 * 将地理范围对齐到 Cesium GeographicTilingScheme 的某一层级瓦片边界，
 * 确保被覆盖区域内的每个瓦片 100% 由有效高程填满，杜绝边缘掉回 0m 悬崖。
 */
function computeSnappedGeoBounds(
    rawBounds: [number, number, number, number],
    maxZoomOverride?: number,
): {
    snapZoom: number;
    minZoom: number;
    maxZoom: number;
    snapped: [number, number, number, number];
} {
    const [xmin, ymin, xmax, ymax] = rawBounds;
    const spanDeg = Math.max(xmax - xmin, ymax - ymin, 1e-5);
    const idealSnap = Math.floor(Math.log2(180 / spanDeg)) + 1;
    const snapZoom = Math.max(14, Math.min(18, idealSnap));
    const tileDeg = 180 / Math.pow(2, snapZoom);

    const x0 = Math.floor((xmin + 180) / tileDeg);
    const x1 = Math.ceil((xmax + 180) / tileDeg);
    const y0 = Math.floor((ymin + 90) / tileDeg);
    const y1 = Math.ceil((ymax + 90) / tileDeg);

    const sw = -180 + x0 * tileDeg;
    const se = -180 + x1 * tileDeg;
    const ss = -90 + y0 * tileDeg;
    const sn = -90 + y1 * tileDeg;

    const envMaxZoom = Number(process.env.TERRAIN_MAX_ZOOM);
    const rawTargetMax = Number.isFinite(maxZoomOverride)
        ? Number(maxZoomOverride)
        : Number.isFinite(envMaxZoom) && envMaxZoom > 0
          ? envMaxZoom
          : 21;
    const maxZoom = Math.max(snapZoom, Math.min(23, Math.round(rawTargetMax)));
    return {
        snapZoom,
        minZoom: snapZoom,
        maxZoom,
        snapped: [sw, ss, se, sn],
    };
}

/**
 * 基于已重投影的 *_4326.tif，生成贴合对齐边界的平滑背景填充 ESRI ASCII Grid，
 * 避免不规则航拍凸包外的 NoData 被 ctb-tile 写成 0m。
 */
async function buildFilledBackgroundAsc(
    tif4326Path: string,
    ascPath: string,
    snapped: [number, number, number, number],
): Promise<{ meanHeight: number; minHeight: number; maxHeight: number }> {
    const tiff = await GeoTIFF.fromFile(tif4326Path);
    const image = await tiff.getImage(0);
    const w = image.getWidth();
    const h = image.getHeight();
    const [xmin, ymin, xmax, ymax] = image.getBoundingBox();
    const nodata = image.getGDALNoData();

    // 若栅格过大（比如超大型测区），采样读出粗分辨率矩阵构建填充底图，严格限制内存
    const sampleW = Math.min(w, 256);
    const sampleH = Math.min(h, 256);
    const rasters = await image.readRasters({ width: sampleW, height: sampleH, interleave: false });
    const src = rasters[0] as ArrayLike<number>;

    let sum = 0;
    let count = 0;
    let minH = Infinity;
    let maxH = -Infinity;
    for (let i = 0; i < src.length; i++) {
        const v = Number(src[i]);
        if (isValidElevation(v, nodata)) {
            sum += v;
            count++;
            if (v < minH) minH = v;
            if (v > maxH) maxH = v;
        }
    }
    const meanHeight = count > 0 ? sum / count : 0;
    if (!Number.isFinite(minH)) minH = 0;
    if (!Number.isFinite(maxH)) maxH = 0;

    // 4 向邻域扩展填充，使边界外围柔和过渡而不出现 0m 断崖
    const filled = new Float32Array(sampleW * sampleH);
    for (let i = 0; i < filled.length; i++) filled[i] = Number(src[i]);

    for (let y = 0; y < sampleH; y++) {
        let last = NaN;
        for (let x = 0; x < sampleW; x++) {
            const idx = y * sampleW + x;
            if (isValidElevation(filled[idx], nodata)) last = filled[idx];
            else if (!Number.isNaN(last)) filled[idx] = last;
        }
        last = NaN;
        for (let x = sampleW - 1; x >= 0; x--) {
            const idx = y * sampleW + x;
            if (isValidElevation(filled[idx], nodata)) last = filled[idx];
            else if (!Number.isNaN(last)) filled[idx] = last;
        }
    }
    for (let x = 0; x < sampleW; x++) {
        let last = NaN;
        for (let y = 0; y < sampleH; y++) {
            const idx = y * sampleW + x;
            if (isValidElevation(filled[idx], nodata)) last = filled[idx];
            else if (!Number.isNaN(last)) filled[idx] = last;
        }
        last = NaN;
        for (let y = sampleH - 1; y >= 0; y--) {
            const idx = y * sampleW + x;
            if (isValidElevation(filled[idx], nodata)) last = filled[idx];
            else if (!Number.isNaN(last)) filled[idx] = last;
        }
    }
    for (let i = 0; i < filled.length; i++) {
        if (!isValidElevation(filled[i], nodata)) filled[i] = meanHeight;
    }

    const [sw, ss, se, sn] = snapped;
    const bw = 128;
    const bh = 128;
    const dx = (se - sw) / bw;
    const dy = (sn - ss) / bh;
    const header = [
        `ncols ${bw}`,
        `nrows ${bh}`,
        `xllcorner ${sw}`,
        `yllcorner ${ss}`,
        `dx ${dx}`,
        `dy ${dy}`,
        'NODATA_value -9999',
        '',
    ].join('\n');

    const lines: string[] = [];
    for (let by = 0; by < bh; by++) {
        const lat = sn - ((by + 0.5) / bh) * (sn - ss);
        const sy = Math.max(0, Math.min(sampleH - 1, Math.floor(((ymax - lat) / (ymax - ymin)) * sampleH)));
        const row: string[] = [];
        for (let bx = 0; bx < bw; bx++) {
            const lon = sw + ((bx + 0.5) / bw) * (se - sw);
            const sx = Math.max(0, Math.min(sampleW - 1, Math.floor(((lon - xmin) / (xmax - xmin)) * sampleW)));
            row.push(filled[sy * sampleW + sx].toFixed(3));
        }
        lines.push(row.join(' '));
    }

    fs.writeFileSync(ascPath, header + lines.join('\n'), 'utf-8');
    return {
        meanHeight: Number(meanHeight.toFixed(2)),
        minHeight: Number(minH.toFixed(2)),
        maxHeight: Number(maxH.toFixed(2)),
    };
}

async function runDockerOrThrow(args: string[], timeoutMs: number, ctbImage: string): Promise<void> {
    try {
        await execFileAsync('docker', args, { maxBuffer: 20 * 1024 * 1024, timeout: timeoutMs });
    } catch (err: any) {
        const classified = classifyDockerTerrainError(err, ctbImage);
        throw new Error(classified.reason);
    }
}

/**
 * 生成单个 DEM (dtm 或 dsm) 的离线 Quantized-Mesh 地形瓦片目录
 */
async function sliceSingleDemToQuantizedMesh(
    sourceTif: string,
    targetDir: string,
    kind: DemKind,
    ctbImage: string,
    maxZoomOverride?: number,
): Promise<TerrainExtentMeta> {
    const parentDir = path.dirname(targetDir);
    const workDir = path.join(parentDir, `.tmp-ctb-${kind}-${Date.now()}`);
    fs.mkdirSync(path.join(workDir, 'out'), { recursive: true });

    try {
        const workSrc = path.join(workDir, `${kind}.tif`);
        fs.copyFileSync(sourceTif, workSrc);

        const dockerVol = `${workDir}:/data`;

        // 1. 重投影为 EPSG:4326 经纬度 GeoTIFF
        await runDockerOrThrow(
            [
                'run',
                '--rm',
                '-v',
                dockerVol,
                ctbImage,
                'gdalwarp',
                '-overwrite',
                '-t_srs',
                'EPSG:4326',
                '-srcnodata',
                '-9999',
                '-dstnodata',
                '-9999',
                '-r',
                'bilinear',
                `/data/${kind}.tif`,
                `/data/${kind}_4326.tif`,
            ],
            10 * 60 * 1000,
            ctbImage,
        );

        const tif4326Path = path.join(workDir, `${kind}_4326.tif`);
        const tiff = await GeoTIFF.fromFile(tif4326Path);
        const image = await tiff.getImage(0);
        const rawBbox = image.getBoundingBox() as [number, number, number, number];
        const [rawW, rawH] = [image.getWidth(), image.getHeight()];

        const { snapZoom, minZoom, maxZoom, snapped } = computeSnappedGeoBounds(rawBbox, maxZoomOverride);
        const [sw, ss, se, sn] = snapped;
        // ctb-tile 在东北边界会向外越界采样半个到 1 个像元，外扩 0.25 个对齐格边距可彻底消除边界 0m 悬崖，
        // 同时 extent.json 仍只开放严格对齐的内框 [sw, ss, se, sn] 给 Cesium 路由
        const padDeg = (180 / Math.pow(2, snapZoom)) * 0.25;
        const paddedBounds: [number, number, number, number] = [
            sw - padDeg,
            ss - padDeg,
            se + padDeg,
            sn + padDeg,
        ];

        // 计算近似原始分辨率对应的度步长（保持与 5cm~20cm 一致且不过度插值膨胀）
        const resX = Math.max((rawBbox[2] - rawBbox[0]) / Math.max(rawW, 1), 4e-7);
        const resY = Math.max((rawBbox[3] - rawBbox[1]) / Math.max(rawH, 1), 4e-7);

        // 2. 构建无 0m 悬崖的平滑填充底层 .asc
        const ascPath = path.join(workDir, 'bg_snap.asc');
        const stats = await buildFilledBackgroundAsc(tif4326Path, ascPath, paddedBounds);

        // 3. 在容器内合成为实体 GeoTIFF 并切为 Quantized-Mesh (.terrain + layer.json)
        const [psw, pss, pse, psn] = paddedBounds;
        const shellCmd = [
            `gdal_translate -a_srs EPSG:4326 /data/bg_snap.asc /data/bg_snap.tif`,
            `gdalwarp -overwrite -t_srs EPSG:4326 -te ${psw} ${pss} ${pse} ${psn} -tr ${resX} ${resY} -r bilinear /data/bg_snap.tif /data/${kind}_4326.tif /data/${kind}_solid.tif`,
            `ctb-tile -f Mesh -C -N -r bilinear -s ${maxZoom} -e 0 -o /data/out /data/${kind}_solid.tif`,
            `ctb-tile -f Mesh -C -N -l -s ${maxZoom} -e 0 -o /data/out /data/${kind}_solid.tif`,
        ].join(' && ');

        await runDockerOrThrow(
            ['run', '--rm', '-v', dockerVol, ctbImage, 'sh', '-c', shellCmd],
            15 * 60 * 1000,
            ctbImage,
        );

        const outDir = path.join(workDir, 'out');
        const layerJsonPath = path.join(outDir, 'layer.json');
        if (!fs.existsSync(layerJsonPath)) {
            throw new Error(`ctb-tile 未产出 layer.json (${kind})`);
        }

        // 校准 layer.json 的 bounds 到测区真实对齐范围，并写入 extent.json 供前端精准混合路由
        try {
            const layerJson = JSON.parse(fs.readFileSync(layerJsonPath, 'utf-8'));
            layerJson.bounds = snapped;
            fs.writeFileSync(layerJsonPath, JSON.stringify(layerJson, null, 2), 'utf-8');
        } catch {}

        const meta: TerrainExtentMeta = {
            kind,
            bounds: snapped,
            rawBounds: rawBbox,
            minZoom,
            maxZoom,
            snapZoom,
            ...stats,
            generatedAt: new Date().toISOString(),
        };
        fs.writeFileSync(path.join(outDir, 'extent.json'), JSON.stringify(meta, null, 2), 'utf-8');

        // 原子切换上线目录
        fs.mkdirSync(parentDir, { recursive: true });
        if (fs.existsSync(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
        try {
            fs.renameSync(outDir, targetDir);
        } catch {
            await fs.promises.cp(outDir, targetDir, { recursive: true, force: true });
        }

        logger.log(
            `🏔️ [${kind.toUpperCase()}] Quantized-Mesh 地形切片就绪 -> ${targetDir} (zoom ${minZoom}~${maxZoom}, mean ${stats.meanHeight}m)`,
        );
        return meta;
    } finally {
        try {
            fs.rmSync(workDir, { recursive: true, force: true });
        } catch {}
    }
}

/**
 * 为指定任务全自动串行离线切片 DTM 与 DSM 地形瓦片（跳过已生成的目录，force=true 可重切）
 */
export async function generateTerrainTilesForTask(
    taskBaseDir: string,
    options: {
        ctbImage?: string;
        force?: boolean;
        maxZoom?: number;
        onKindCompleted?: (kind: DemKind, meta: TerrainExtentMeta) => void | Promise<void>;
    } = {},
): Promise<{ dtm: TerrainExtentMeta | null; dsm: TerrainExtentMeta | null }> {
    const ctbImage = options.ctbImage || process.env.TERRAIN_CTB_IMAGE || DEFAULT_CTB_IMAGE;
    const result: { dtm: TerrainExtentMeta | null; dsm: TerrainExtentMeta | null } = { dtm: null, dsm: null };
    let dockerVerified = false;

    for (const kind of ['dtm', 'dsm'] as DemKind[]) {
        const sourceTif = path.join(taskBaseDir, 'odm_dem', `${kind}.tif`);
        if (!fs.existsSync(sourceTif)) continue;

        const targetDir = path.join(taskBaseDir, 'terrain_tiles', kind);
        const layerPath = path.join(targetDir, 'layer.json');
        const extentPath = path.join(targetDir, 'extent.json');

        if (!options.force && fs.existsSync(layerPath) && fs.existsSync(extentPath)) {
            try {
                result[kind] = JSON.parse(fs.readFileSync(extentPath, 'utf-8')) as TerrainExtentMeta;
                continue;
            } catch {}
        }

        if (!dockerVerified) {
            const envCheck = await checkDockerTerrainEnv({
                ctbImage,
                forceRefresh: Boolean(options.force),
            });
            if (!envCheck.ok) {
                throw new Error(envCheck.reason || 'Docker 地形切片环境不可用');
            }
            dockerVerified = true;
        }

        const meta = await sliceSingleDemToQuantizedMesh(sourceTif, targetDir, kind, ctbImage, options.maxZoom);
        result[kind] = meta;
        await options.onKindCompleted?.(kind, meta);
    }

    return result;
}

async function getDemReader(tifPath: string, projDef: string): Promise<CachedDemReader | null> {
    if (!fs.existsSync(tifPath)) return null;
    const stat = fs.statSync(tifPath);
    const cached = readerCache.get(tifPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.projDef === projDef) {
        return cached;
    }

    const tiff = await GeoTIFF.fromFile(tifPath);
    const image = await tiff.getImage(0);
    const origin = image.getOrigin();
    const resolution = image.getResolution();
    const nodata = image.getGDALNoData();

    const converter = proj4('EPSG:4326', projDef);
    const entry: CachedDemReader = {
        mtimeMs: stat.mtimeMs,
        tiff,
        image,
        width: image.getWidth(),
        height: image.getHeight(),
        originX: origin[0],
        originY: origin[1],
        pixelSizeX: resolution[0],
        pixelSizeY: resolution[1],
        nodata,
        projDef,
        toNative: (lonLat) => converter.forward(lonLat) as [number, number],
    };

    if (readerCache.size >= MAX_READER_CACHE) {
        const firstKey = readerCache.keys().next().value;
        if (firstKey) readerCache.delete(firstKey);
    }
    readerCache.set(tifPath, entry);
    return entry;
}

async function readSinglePixelElevation(
    tifPath: string,
    projDef: string,
    lon: number,
    lat: number,
): Promise<number | null> {
    const reader = await getDemReader(tifPath, projDef);
    if (!reader) return null;

    const [nativeX, nativeY] = reader.toNative([lon, lat]);
    const px = Math.floor((nativeX - reader.originX) / reader.pixelSizeX);
    const py = Math.floor((nativeY - reader.originY) / reader.pixelSizeY);
    if (px < 0 || px >= reader.width || py < 0 || py >= reader.height) {
        return null;
    }

    const rasters = await reader.image.readRasters({
        window: [px, py, px + 1, py + 1],
        interleave: false,
    });
    const val = Number((rasters[0] as ArrayLike<number>)[0]);
    if (!isValidElevation(val, reader.nodata)) {
        return null;
    }
    return Number(val.toFixed(2));
}

/**
 * 轻量单点 DEM 查询：读取同一经纬度位置的 DTM 裸地海拔、DSM 表面海拔与地物净高 (DSM - DTM)
 */
export async function sampleDemAtLonLat(
    candidateDirs: string[],
    lon: number,
    lat: number,
): Promise<DemSampleResult> {
    const resolveFile = (...segments: string[]): string | null => {
        for (const dir of candidateDirs) {
            if (!dir) continue;
            const full = path.join(dir, ...segments);
            if (fs.existsSync(full)) return full;
        }
        return null;
    };

    const projPath = resolveFile('odm_georeferencing', 'proj.txt');
    const dtmPath = resolveFile('odm_dem', 'dtm.tif');
    const dsmPath = resolveFile('odm_dem', 'dsm.tif');
    if (!projPath || (!dtmPath && !dsmPath)) {
        return { dtm: null, dsm: null, heightAboveGround: null };
    }

    const projDef = fs.readFileSync(projPath, 'utf-8').trim();
    if (!projDef) {
        return { dtm: null, dsm: null, heightAboveGround: null };
    }

    const [dtm, dsm] = await Promise.all([
        dtmPath ? readSinglePixelElevation(dtmPath, projDef, lon, lat).catch(() => null) : Promise.resolve(null),
        dsmPath ? readSinglePixelElevation(dsmPath, projDef, lon, lat).catch(() => null) : Promise.resolve(null),
    ]);

    const heightAboveGround =
        dtm !== null && dsm !== null ? Number(Math.max(0, dsm - dtm).toFixed(2)) : null;

    return { dtm, dsm, heightAboveGround };
}
