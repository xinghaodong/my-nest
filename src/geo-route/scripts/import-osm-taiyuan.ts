import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import { createGeoPool } from './load-env';

/**
 * 太原主城区 OpenStreetMap (Overpass API) 路网与地名导入脚本
 *
 * 用法（在 my-nest 目录下执行）:
 *   1. 在线拉取并入库:
 *      npx ts-node src/geo-route/scripts/import-osm-taiyuan.ts
 *   2. 使用已下载的 Overpass JSON 离线入库:
 *      npx ts-node src/geo-route/scripts/import-osm-taiyuan.ts --file=./tmp/taiyuan_osm.json
 *
 * 说明:
 *   - OSM 原始坐标即 WGS84 (EPSG:4326)，无需 GCJ-02 转换
 *   - 默认幂等覆盖 source='osm' 的旧数据，不动 source='simulated' / 'manual'
 */

// 太原主城区包围盒: [south, west, north, east]（覆盖迎泽/小店北/杏花岭/万柏林东/迎泽大街/太原站）
const DEFAULT_BBOX: [number, number, number, number] = [37.76, 112.46, 37.93, 112.65];

const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const HIGHWAY_CLASSES = [
    'motorway',
    'trunk',
    'primary',
    'secondary',
    'tertiary',
    'unclassified',
    'motorway_link',
    'trunk_link',
    'primary_link',
    'secondary_link',
    'tertiary_link',
];

interface OverpassElement {
    type: 'node' | 'way' | 'relation';
    id: number;
    lat?: number;
    lon?: number;
    center?: { lat: number; lon: number };
    geometry?: Array<{ lat: number; lon: number }>;
    tags?: Record<string, string>;
}

interface OverpassResponse {
    elements: OverpassElement[];
}

function buildOverpassQuery(bbox: [number, number, number, number]): string {
    const b = bbox.join(',');
    const hwRegex = HIGHWAY_CLASSES.join('|');
    // 放开 name 过滤并纳入 unclassified / tertiary_link，避免无名连接段造成路网断口
    return `
[out:json][timeout:90];
(
  way["highway"~"^(${hwRegex})$"](${b});
  nwr["amenity"~"^(school|hospital|university|college)$"]["name"](${b});
  nwr["railway"="station"]["name"](${b});
  nwr["leisure"="park"]["name"](${b});
  nwr["place"="square"]["name"](${b});
);
out tags center geom;
`.trim();
}

function mapPlaceType(tags: Record<string, string>): string {
    if (tags.railway === 'station') return 'station';
    if (tags.amenity === 'school' || tags.amenity === 'university' || tags.amenity === 'college') return 'school';
    if (tags.amenity === 'hospital') return 'hospital';
    if (tags.leisure === 'park') return 'park';
    if (tags.place === 'square') return 'square';
    return 'landmark';
}

function getArgValue(prefix: string): string | null {
    const hit = process.argv.find(a => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : null;
}

async function fetchFromOverpass(query: string): Promise<OverpassResponse> {
    let lastErr: any = null;
    for (const url of OVERPASS_ENDPOINTS) {
        try {
            console.log(`正在从 Overpass 拉取太原 OSM 数据: ${url}`);
            const res = await axios.post<OverpassResponse>(url, `data=${encodeURIComponent(query)}`, {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 70000,
            });
            if (Array.isArray(res.data?.elements)) {
                console.log(`✅ 拉取成功，共 ${res.data.elements.length} 条原始 OSM 要素`);
                return res.data;
            }
        } catch (err: any) {
            lastErr = err;
            console.warn(`⚠️ ${url} 失败: ${err?.message || err}，尝试下一个镜像...`);
        }
    }
    throw new Error(`所有 Overpass 镜像均不可用，请检查网络或改用 --file=离线JSON 导入。最后错误: ${lastErr?.message || lastErr}`);
}

async function main() {
    const offlineFile = getArgValue('--file=');
    const saveFile = getArgValue('--save=');

    let data: OverpassResponse;
    if (offlineFile) {
        const fullPath = path.resolve(process.cwd(), offlineFile);
        console.log(`从离线文件读取 OSM 数据: ${fullPath}`);
        data = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
    } else {
        const query = buildOverpassQuery(DEFAULT_BBOX);
        data = await fetchFromOverpass(query);
        if (saveFile) {
            const outPath = path.resolve(process.cwd(), saveFile);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, JSON.stringify(data), 'utf-8');
            console.log(`已缓存原始 OSM JSON 至: ${outPath}`);
        }
    }

    const roads: Array<{ name: string | null; nameZh: string | null; roadClass: string; coords: [number, number][] }> = [];
    const places: Array<{ name: string; aliases: string[]; type: string; lon: number; lat: number }> = [];
    const seenPlaceKeys = new Set<string>();

    for (const el of data.elements || []) {
        const tags = el.tags || {};
        if (el.type === 'way' && tags.highway && Array.isArray(el.geometry) && el.geometry.length >= 2) {
            const coords: [number, number][] = el.geometry
                .filter(p => Number.isFinite(p.lon) && Number.isFinite(p.lat))
                .map(p => [p.lon, p.lat]);
            if (coords.length < 2) continue;

            roads.push({
                name: tags.name || tags['name:zh'] || null,
                nameZh: tags['name:zh'] || tags.name || null,
                roadClass: tags.highway,
                coords,
            });
            continue;
        }

        const isPoi =
            Boolean(tags.name) &&
            (tags.amenity === 'school' ||
                tags.amenity === 'hospital' ||
                tags.amenity === 'university' ||
                tags.amenity === 'college' ||
                tags.railway === 'station' ||
                tags.leisure === 'park' ||
                tags.place === 'square');

        if (!isPoi) continue;
        const lon = el.lon ?? el.center?.lon;
        const lat = el.lat ?? el.center?.lat;
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;

        const name = (tags['name:zh'] || tags.name || '').trim();
        if (!name) continue;
        const dedupeKey = `${name}|${lon!.toFixed(4)}|${lat!.toFixed(4)}`;
        if (seenPlaceKeys.has(dedupeKey)) continue;
        seenPlaceKeys.add(dedupeKey);

        const aliases = [tags.name, tags['name:zh'], tags['name:en'], tags.alt_name]
            .filter((v): v is string => Boolean(v && v.trim() && v.trim() !== name))
            .map(v => v.trim());

        places.push({
            name,
            aliases: Array.from(new Set(aliases)),
            type: mapPlaceType(tags),
            lon: lon!,
            lat: lat!,
        });
    }

    console.log(`清洗完成: 路网 ${roads.length} 条，地标/POI ${places.length} 个`);
    if (roads.length === 0 && places.length === 0) {
        console.warn('未解析到有效要素，跳过写库。');
        return;
    }

    const pool = createGeoPool();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM roads WHERE source = 'osm'`);
        await client.query(`DELETE FROM places WHERE source = 'osm'`);

        // 批量写入路网（每批 200 条），避免数千上万条逐条 INSERT 过慢
        const BATCH_SIZE = 200;
        for (let i = 0; i < roads.length; i += BATCH_SIZE) {
            const batch = roads.slice(i, i + BATCH_SIZE);
            const values: any[] = [];
            const placeholders = batch
                .map((r, idx) => {
                    const base = idx * 4;
                    values.push(
                        r.name,
                        r.nameZh,
                        JSON.stringify({ type: 'LineString', coordinates: r.coords }),
                        r.roadClass,
                    );
                    return `($${base + 1}, $${base + 2}, ST_Force3D(ST_SetSRID(ST_GeomFromGeoJSON($${base + 3}), 4326)), $${base + 4}, 'osm', NOW())`;
                })
                .join(', ');
            await client.query(
                `INSERT INTO roads (name, name_zh, geom, road_class, source, updated_at) VALUES ${placeholders}`,
                values,
            );
        }

        for (const p of places) {
            await client.query(
                `INSERT INTO places (name, aliases, geom, type, source, updated_at)
                 VALUES ($1, $2::jsonb, ST_Force3D(ST_SetSRID(ST_MakePoint($3, $4), 4326)), $5, 'osm', NOW())`,
                [p.name, JSON.stringify(p.aliases), p.lon, p.lat, p.type],
            );
        }

        await client.query('COMMIT');
        console.log(`✅ OSM 太原数据入库完成: roads=${roads.length}, places=${places.length}`);
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
        await pool.end();
    }
}

main().catch(err => {
    console.error('❌ OSM 导入失败:', err?.message || err);
    process.exit(1);
});
