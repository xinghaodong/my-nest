import { fromFile } from 'geotiff';
import { createGeoPool } from './load-env';
import { resolveDefaultDemPath } from '../utils/dem-sampler';

/**
 * 一次性将本地 shanxi_12.5m_4326.tif (WGS84 椭球高 HAE) 烘培进 PostGIS 的 roads (LineStringZ) 与 places (PointZ)
 *
 * 优势:
 * - 原生 PostGIS 3D 几何 (LineStringZ / PointZ)，ST_DWithin / ST_Intersects / GiST 索引完全兼容
 * - ST_AsGeoJSON(geom) 直接输出 [lon, lat, z]，前后端无需额外拆字段或运行期查 DEM
 * - 一次性把太原范围 DEM 窗口读入 Float32Array（仅 ~9MB），几万个顶点采样耗时 < 10ms
 *
 * 用法:
 *   node dist/geo-route/scripts/bake-dem-z.js
 */

interface DemWindow {
    minLon: number;
    maxLat: number;
    resX: number;
    resY: number;
    w: number;
    h: number;
    data: Float32Array;
    nodata: number | null;
    sample(lon: number, lat: number): number;
}

async function loadTaiyuanDemWindow(
    demPath: string,
    queryBounds: { minLon: number; minLat: number; maxLon: number; maxLat: number },
): Promise<DemWindow> {
    const tiff = await fromFile(demPath);
    const img = await tiff.getImage();
    const [rawMinLon, rawMinLat, rawMaxLon, rawMaxLat] = img.getBoundingBox();
    const imgW = img.getWidth();
    const imgH = img.getHeight();
    const [rx, ry] = img.getResolution();
    const resX = Math.abs(rx);
    const resY = Math.abs(ry);
    const nd = img.getGDALNoData();
    const nodata = nd !== null && nd !== undefined ? Number(nd) : null;

    // 留出 0.02° 缓冲边距
    const pad = 0.02;
    const x0 = Math.max(0, Math.floor((queryBounds.minLon - pad - rawMinLon) / resX));
    const x1 = Math.min(imgW, Math.ceil((queryBounds.maxLon + pad - rawMinLon) / resX));
    const y0 = Math.max(0, Math.floor((rawMaxLat - (queryBounds.maxLat + pad)) / resY));
    const y1 = Math.min(imgH, Math.ceil((rawMaxLat - (queryBounds.minLat - pad)) / resY));
    const w = x1 - x0;
    const h = y1 - y0;

    console.log(`正在读取太原 DEM 窗口: ${w} x ${h} 像元 (${((w * h * 4) / 1024 / 1024).toFixed(1)} MB)`);
    const rasters = await img.readRasters({ window: [x0, y0, x1, y1], samples: [0] });
    const src = rasters[0] as ArrayLike<number>;
    const data = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) data[i] = Number(src[i]);

    const winMinLon = rawMinLon + x0 * resX;
    const winMaxLat = rawMaxLat - y0 * resY;

    const getVal = (px: number, py: number): number | null => {
        if (px < 0 || px >= w || py < 0 || py >= h) return null;
        const v = data[py * w + px];
        if (!Number.isFinite(v)) return null;
        if (nodata !== null && Math.abs(v - nodata) < 1e-3) return null;
        if (v < -500 || v > 9000) return null;
        return v;
    };

    // 双线性插值，让坡道高程平滑连续
    const sample = (lon: number, lat: number): number => {
        const fx = (lon - winMinLon) / resX - 0.5;
        const fy = (winMaxLat - lat) / resY - 0.5;
        const x = Math.floor(fx);
        const y = Math.floor(fy);
        const tx = Math.max(0, Math.min(1, fx - x));
        const ty = Math.max(0, Math.min(1, fy - y));

        const v00 = getVal(x, y);
        const v10 = getVal(x + 1, y);
        const v01 = getVal(x, y + 1);
        const v11 = getVal(x + 1, y + 1);

        if (v00 !== null && v10 !== null && v01 !== null && v11 !== null) {
            const top = v00 * (1 - tx) + v10 * tx;
            const bot = v01 * (1 - tx) + v11 * tx;
            return Number((top * (1 - ty) + bot * ty).toFixed(2));
        }
        const fallback = v00 ?? v10 ?? v01 ?? v11 ?? getVal(Math.round(fx), Math.round(fy));
        return fallback !== null ? Number(fallback.toFixed(2)) : 790;
    };

    return { minLon: winMinLon, maxLat: winMaxLat, resX, resY, w, h, data, nodata, sample };
}

/**
 * 估算两点间近似水平距离（米，太原纬度足够精确）
 */
function approxDistMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
    const midLatRad = (((lat1 + lat2) / 2) * Math.PI) / 180;
    const dx = (lon2 - lon1) * 111320 * Math.cos(midLatRad);
    const dy = (lat2 - lat1) * 110540;
    return Math.hypot(dx, dy);
}

/**
 * 3D 自适应加密采样：
 * 对相邻两点间按约 20m 步长采样真实 DEM 高程，仅在垂直偏差 > 0.6m 或跨度 > 80m 时保留中间拐点，
 * 既避免长直线弦穿地被地形裁剪，又避免平地路段无意义膨胀。
 */
function densifySegment3D(
    p0: [number, number, number],
    p1: [number, number, number],
    dem: DemWindow,
    sampleStepM = 20,
    zTolM = 0.6,
    maxSpanM = 80,
): [number, number, number][] {
    const dist = approxDistMeters(p0[0], p0[1], p1[0], p1[1]);
    if (dist <= sampleStepM * 1.2) return [];

    const steps = Math.max(2, Math.ceil(dist / sampleStepM));
    const samples: { t: number; lon: number; lat: number; z: number }[] = [
        { t: 0, lon: p0[0], lat: p0[1], z: p0[2] },
    ];
    for (let k = 1; k < steps; k++) {
        const t = k / steps;
        const lon = p0[0] + (p1[0] - p0[0]) * t;
        const lat = p0[1] + (p1[1] - p0[1]) * t;
        samples.push({ t, lon, lat, z: dem.sample(lon, lat) });
    }
    samples.push({ t: 1, lon: p1[0], lat: p1[1], z: p1[2] });

    const keep = new Uint8Array(samples.length);
    keep[0] = 1;
    keep[samples.length - 1] = 1;

    const stack: [number, number][] = [[0, samples.length - 1]];
    while (stack.length > 0) {
        const [a, b] = stack.pop()!;
        if (b - a <= 1) continue;
        const sa = samples[a];
        const sb = samples[b];
        const span = dist * (sb.t - sa.t);

        let maxErr = -1;
        let maxIdx = -1;
        for (let i = a + 1; i < b; i++) {
            const ratio = (samples[i].t - sa.t) / (sb.t - sa.t);
            const expectedZ = sa.z + (sb.z - sa.z) * ratio;
            const err = Math.abs(samples[i].z - expectedZ);
            if (err > maxErr) {
                maxErr = err;
                maxIdx = i;
            }
        }

        if (maxErr > zTolM || (span > maxSpanM && maxIdx > a)) {
            const splitIdx = maxErr > zTolM ? maxIdx : Math.floor((a + b) / 2);
            keep[splitIdx] = 1;
            stack.push([a, splitIdx], [splitIdx, b]);
        }
    }

    const inserted: [number, number, number][] = [];
    for (let i = 1; i < samples.length - 1; i++) {
        if (keep[i]) {
            inserted.push([Number(samples[i].lon.toFixed(7)), Number(samples[i].lat.toFixed(7)), samples[i].z]);
        }
    }
    return inserted;
}

async function main() {
    const pool = createGeoPool();
    const client = await pool.connect();

    try {
        // 1. 幂等升级表几何列为原生 3D (LineStringZ / PointZ)，不丢索引与已有数据
        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM geometry_columns
                    WHERE f_table_name = 'roads' AND f_geometry_column = 'geom' AND coord_dimension = 2
                ) THEN
                    ALTER TABLE roads
                    ALTER COLUMN geom TYPE geometry(LineStringZ, 4326)
                    USING ST_Force3D(geom);
                END IF;

                IF EXISTS (
                    SELECT 1 FROM geometry_columns
                    WHERE f_table_name = 'places' AND f_geometry_column = 'geom' AND coord_dimension = 2
                ) THEN
                    ALTER TABLE places
                    ALTER COLUMN geom TYPE geometry(PointZ, 4326)
                    USING ST_Force3D(geom);
                END IF;
            END $$;
        `);

        // 2. 获取现有数据的实际包围盒
        const extRes = await client.query(`
            SELECT
                LEAST(r.minx, p.minx) AS min_lon,
                LEAST(r.miny, p.miny) AS min_lat,
                GREATEST(r.maxx, p.maxx) AS max_lon,
                GREATEST(r.maxy, p.maxy) AS max_lat
            FROM (SELECT ST_XMin(ST_Extent(geom)) AS minx, ST_YMin(ST_Extent(geom)) AS miny,
                         ST_XMax(ST_Extent(geom)) AS maxx, ST_YMax(ST_Extent(geom)) AS maxy FROM roads) r,
                 (SELECT ST_XMin(ST_Extent(geom)) AS minx, ST_YMin(ST_Extent(geom)) AS miny,
                         ST_XMax(ST_Extent(geom)) AS maxx, ST_YMax(ST_Extent(geom)) AS maxy FROM places) p
        `);
        const b = extRes.rows[0];
        if (!b || b.min_lon === null) {
            console.log('roads / places 表为空，无需烘培。');
            return;
        }

        const demPath = resolveDefaultDemPath();
        const t0 = Date.now();
        const dem = await loadTaiyuanDemWindow(demPath, {
            minLon: Number(b.min_lon),
            minLat: Number(b.min_lat),
            maxLon: Number(b.max_lon),
            maxLat: Number(b.max_lat),
        });
        console.log(`✅ DEM 窗口加载完成 (${Date.now() - t0} ms)`);

        // 3. 批量烘培 roads 顶点 Z 值 (WGS84 HAE) + 3D 自适应加密起伏拐点
        const roadRows = await client.query(`SELECT id, ST_AsGeoJSON(geom) AS geojson FROM roads`);
        let rawVertexCount = 0;
        let vertexCount = 0;
        const tBake = Date.now();

        await client.query('BEGIN');
        const BATCH = 200;
        for (let i = 0; i < roadRows.rows.length; i += BATCH) {
            const slice = roadRows.rows.slice(i, i + BATCH);
            const ids: string[] = [];
            const geojsons: string[] = [];

            for (const row of slice) {
                const g = JSON.parse(row.geojson);
                if (g.type !== 'LineString' || !Array.isArray(g.coordinates) || g.coordinates.length < 2) continue;
                const coords3d: [number, number, number][] = [];
                const orig = g.coordinates as [number, number, number?][];
                rawVertexCount += orig.length;

                let prev: [number, number, number] = [orig[0][0], orig[0][1], dem.sample(orig[0][0], orig[0][1])];
                coords3d.push(prev);
                for (let k = 1; k < orig.length; k++) {
                    const curr: [number, number, number] = [orig[k][0], orig[k][1], dem.sample(orig[k][0], orig[k][1])];
                    const midPts = densifySegment3D(prev, curr, dem);
                    for (const mp of midPts) coords3d.push(mp);
                    coords3d.push(curr);
                    prev = curr;
                }
                vertexCount += coords3d.length;
                ids.push(String(row.id));
                geojsons.push(JSON.stringify({ type: 'LineString', coordinates: coords3d }));
            }

            if (ids.length > 0) {
                await client.query(
                    `UPDATE roads AS r
                     SET geom = ST_SetSRID(ST_GeomFromGeoJSON(v.gj), 4326)
                     FROM (SELECT UNNEST($1::bigint[]) AS id, UNNEST($2::text[]) AS gj) AS v
                     WHERE r.id = v.id`,
                    [ids, geojsons],
                );
            }
        }

        // 4. 批量烘培 places 点 Z 值 (WGS84 HAE)
        const placeRows = await client.query(`SELECT id, ST_X(geom) AS lon, ST_Y(geom) AS lat FROM places`);
        const pIds: string[] = [];
        const pLons: number[] = [];
        const pLats: number[] = [];
        const pZs: number[] = [];
        for (const row of placeRows.rows) {
            const lon = Number(row.lon);
            const lat = Number(row.lat);
            pIds.push(String(row.id));
            pLons.push(lon);
            pLats.push(lat);
            pZs.push(dem.sample(lon, lat));
        }
        if (pIds.length > 0) {
            await client.query(
                `UPDATE places AS p
                 SET geom = ST_SetSRID(ST_MakePoint(v.lon, v.lat, v.z), 4326)
                 FROM (SELECT UNNEST($1::bigint[]) AS id, UNNEST($2::double precision[]) AS lon,
                              UNNEST($3::double precision[]) AS lat, UNNEST($4::double precision[]) AS z) AS v
                 WHERE p.id = v.id`,
                [pIds, pLons, pLats, pZs],
            );
        }

        await client.query('COMMIT');
        console.log(
            `✅ DEM Z 高程烘培完成 (${Date.now() - tBake} ms): roads=${roadRows.rows.length} 条 (原始 ${rawVertexCount} -> 自适应加密后 ${vertexCount} 顶点), places=${pIds.length} 个`,
        );

        // 5. 校验 Z 范围与 GeoJSON 体积
        const statsRes = await client.query(`
            SELECT
                (SELECT MIN(ST_ZMin(geom))::numeric(6,1) FROM roads) AS r_min_z,
                (SELECT MAX(ST_ZMax(geom))::numeric(6,1) FROM roads) AS r_max_z,
                (SELECT (SUM(octet_length(ST_AsGeoJSON(geom))) / 1024.0 / 1024.0)::numeric(6,2) FROM roads) AS r_mb,
                (SELECT MIN(ST_Z(geom))::numeric(6,1) FROM places) AS p_min_z,
                (SELECT MAX(ST_Z(geom))::numeric(6,1) FROM places) AS p_max_z
        `);
        const s = statsRes.rows[0];
        console.log(`roads Z 范围 (HAE): ${s.r_min_z}m ~ ${s.r_max_z}m | 完整 GeoJSON 体积: ${s.r_mb} MB`);
        console.log(`places Z 范围 (HAE): ${s.p_min_z}m ~ ${s.p_max_z}m`);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
        await pool.end();
    }
}

main().catch(err => {
    console.error('❌ DEM 烘培失败:', err?.message || err);
    process.exit(1);
});
