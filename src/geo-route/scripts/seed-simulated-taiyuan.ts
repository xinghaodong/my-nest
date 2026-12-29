import { createGeoPool } from './load-env';
import { ShanxiDemSampler } from '../utils/dem-sampler';

/**
 * 太原主城区模拟禁飞区 / 障碍物 / 示例起降点生成脚本（确定性种子 + 城区密度加权）
 *
 * 用法（在 my-nest 目录下执行）:
 *   npx ts-node src/geo-route/scripts/seed-simulated-taiyuan.ts
 *
 * 特点:
 *   - 全部写入 source='simulated' 与 is_simulated=true，界面严格与真实数据区分
 *   - 按城区核心节点高斯聚集分布，拒绝均匀撒点
 *   - 障碍物 ground_height 直接从本地 shanxi_12.5m_4326.tif 采样真海拔 (ASL)
 *   - 幂等: 仅清理 source='simulated' 旧数据，不动 source='osm' / 'manual'
 */

// 确定性伪随机数 (Mulberry32)，确保每次生成完全可复现
function createRng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randNormal(rng: () => number): number {
    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// 太原核心聚集中心（WGS84）: 决定城区障碍物密度
const DENSITY_CENTERS = [
    { name: '五一广场核心', lon: 112.5625, lat: 37.8615, weight: 0.25, spreadDeg: 0.015 },
    { name: '太原站商圈', lon: 112.5835, lat: 37.8612, weight: 0.20, spreadDeg: 0.012 },
    { name: '亲贤长风商圈', lon: 112.5610, lat: 37.8130, weight: 0.25, spreadDeg: 0.018 },
    { name: '漪汾桥西岸', lon: 112.5170, lat: 37.8780, weight: 0.15, spreadDeg: 0.014 },
    { name: '南中环南站片区', lon: 112.5750, lat: 37.7910, weight: 0.15, spreadDeg: 0.016 },
];

// 预设模拟禁飞/限高区（确保围绕主干道形成真实绕行挑战，又不完全封死）
const SIMULATED_NFZ_DEFS = [
    { name: '【模拟】禁飞区-五一广场东侧', lon: 112.5715, lat: 37.8632, rxM: 180, ryM: 140, minH: 0, maxH: 180, level: 'forbidden' },
    { name: '【模拟】禁飞区-迎泽大街北侧示范', lon: 112.5485, lat: 37.8660, rxM: 210, ryM: 150, minH: 0, maxH: 220, level: 'forbidden' },
    { name: '【模拟】限高区-迎泽公园南侧', lon: 112.5565, lat: 37.8505, rxM: 260, ryM: 170, minH: 0, maxH: 95, level: 'restricted' },
    { name: '【模拟】禁飞区-太原站北咽喉', lon: 112.5870, lat: 37.8690, rxM: 240, ryM: 160, minH: 0, maxH: 300, level: 'forbidden' },
    { name: '【模拟】禁飞区-滨河东路北段', lon: 112.5335, lat: 37.8725, rxM: 170, ryM: 220, minH: 0, maxH: 160, level: 'forbidden' },
    { name: '【模拟】限高区-亲贤街学校周边', lon: 112.5540, lat: 37.8170, rxM: 220, ryM: 160, minH: 0, maxH: 100, level: 'restricted' },
    { name: '【模拟】禁飞区-长风商务区核心', lon: 112.5330, lat: 37.8140, rxM: 230, ryM: 180, minH: 0, maxH: 260, level: 'forbidden' },
    { name: '【模拟】警示区-南站进场走廊', lon: 112.5960, lat: 37.7935, rxM: 320, ryM: 190, minH: 0, maxH: 140, level: 'warning' },
    { name: '【模拟】禁飞区-府西街示例', lon: 112.5580, lat: 37.8765, rxM: 190, ryM: 130, minH: 0, maxH: 200, level: 'forbidden' },
    { name: '【模拟】限高区-万柏林医院片区', lon: 112.5090, lat: 37.8595, rxM: 210, ryM: 150, minH: 0, maxH: 110, level: 'restricted' },
];

// 预设常用起降点（WGS84，均标明模拟/示例）
const SIMULATED_TAKEOFF_PLACES = [
    { name: '【模拟起降点】迎泽公园南门广场', lon: 112.5585, lat: 37.8535, aliases: ['迎泽公园南门', '迎泽南门起降点'] },
    { name: '【模拟起降点】太原站西广场外围', lon: 112.5782, lat: 37.8598, aliases: ['太原站起降点'] },
    { name: '【模拟起降点】汾河公园西岸草坪', lon: 112.5238, lat: 37.8575, aliases: ['汾河西岸', '滨河起降点'] },
    { name: '【模拟起降点】长风桥东广场', lon: 112.5415, lat: 37.8138, aliases: ['长风桥东'] },
    { name: '【模拟起降点】太原南站西侧外围', lon: 112.5872, lat: 37.7918, aliases: ['太原南站起降点'] },
];

function metersToDegLon(meters: number, latDeg: number): number {
    return meters / (111320 * Math.cos((latDeg * Math.PI) / 180));
}

function metersToDegLat(meters: number): number {
    return meters / 110540;
}

function buildPolygonRing(
    centerLon: number,
    centerLat: number,
    rxM: number,
    ryM: number,
    sides: number,
    rotRad: number,
): [number, number][] {
    const ring: [number, number][] = [];
    for (let i = 0; i < sides; i++) {
        const theta = rotRad + (i / sides) * Math.PI * 2;
        const dxM = Math.cos(theta) * rxM;
        const dyM = Math.sin(theta) * ryM;
        ring.push([
            Number((centerLon + metersToDegLon(dxM, centerLat)).toFixed(6)),
            Number((centerLat + metersToDegLat(dyM)).toFixed(6)),
        ]);
    }
    ring.push([...ring[0]]);
    return ring;
}

function pickDensityCenter(rng: () => number) {
    let r = rng();
    for (const c of DENSITY_CENTERS) {
        r -= c.weight;
        if (r <= 0) return c;
    }
    return DENSITY_CENTERS[0];
}

async function main() {
    const rng = createRng(20261229);
    const dem = new ShanxiDemSampler();
    const demReady = await dem.init();
    if (demReady) {
        console.log(`✅ 已加载本地山西 DEM: ${dem.demPath}`);
    } else {
        console.warn(`⚠️ 未找到本地 DEM (${dem.demPath})，ground_height 将回退为太原平均海拔 800m`);
    }

    const sampleGround = async (lon: number, lat: number): Promise<number> => {
        if (!demReady) return 800;
        const val = await dem.sampleAsl(lon, lat);
        return val !== null ? val : 800;
    };

    // 1. 生成模拟禁飞区（将相对地面高度转为 ASL 正高存库，统一高度基准）
    const nfzRows: Array<{
        name: string;
        ring: [number, number][];
        minH: number;
        maxH: number;
        level: string;
    }> = [];
    for (let i = 0; i < SIMULATED_NFZ_DEFS.length; i++) {
        const d = SIMULATED_NFZ_DEFS[i];
        const groundAsl = await sampleGround(d.lon, d.lat);
        const sides = i % 2 === 0 ? 6 : 8;
        const ring = buildPolygonRing(d.lon, d.lat, d.rxM, d.ryM, sides, rng() * Math.PI);
        nfzRows.push({
            name: d.name,
            ring,
            minH: Number((groundAsl + d.minH).toFixed(2)),
            maxH: Number((groundAsl + d.maxH).toFixed(2)),
            level: d.level,
        });
    }

    // 2. 生成 200 个城区密度聚集的模拟障碍物（建筑/高塔）
    const OBSTACLE_COUNT = 200;
    const obstacleRows: Array<{
        name: string;
        type: string;
        geojson: string;
        groundHeight: number;
        height: number;
    }> = [];

    for (let i = 1; i <= OBSTACLE_COUNT; i++) {
        const center = pickDensityCenter(rng);
        const lon = Number((center.lon + randNormal(rng) * center.spreadDeg).toFixed(6));
        const lat = Number((center.lat + randNormal(rng) * center.spreadDeg * 0.85).toFixed(6));
        const groundHeight = await sampleGround(lon, lat);

        const isTower = rng() < 0.22;
        const type = isTower ? 'tower' : 'building';
        const height = isTower
            ? Number((45 + rng() * 95).toFixed(1))   // 高塔/铁塔 45~140m
            : Number((22 + rng() * 88).toFixed(1));  // 建筑 22~110m

        let geojson: string;
        if (isTower) {
            geojson = JSON.stringify({ type: 'Point', coordinates: [lon, lat] });
        } else {
            const halfW = 14 + rng() * 24;
            const halfH = 12 + rng() * 20;
            const ring = buildPolygonRing(lon, lat, halfW, halfH, 4, rng() * Math.PI);
            geojson = JSON.stringify({ type: 'Polygon', coordinates: [ring] });
        }

        obstacleRows.push({
            name: `【模拟】${center.name}-${type === 'tower' ? '高塔' : '建筑'}-${String(i).padStart(3, '0')}`,
            type,
            geojson,
            groundHeight,
            height,
        });
    }

    await dem.close();

    // 3. 写入 PostGIS（幂等：仅替换 source='simulated'）
    const pool = createGeoPool();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM no_fly_zones WHERE source = 'simulated'`);
        await client.query(`DELETE FROM obstacles WHERE source = 'simulated'`);
        await client.query(`DELETE FROM places WHERE source = 'simulated'`);

        for (const z of nfzRows) {
            const geojson = JSON.stringify({ type: 'Polygon', coordinates: [z.ring] });
            await client.query(
                `INSERT INTO no_fly_zones (name, geom, min_height, max_height, height_mode, level, source, is_simulated, updated_at)
                 VALUES ($1, ST_SetSRID(ST_GeomFromGeoJSON($2), 4326), $3, $4, 'ASL', $5, 'simulated', TRUE, NOW())`,
                [z.name, geojson, z.minH, z.maxH, z.level],
            );
        }

        for (const o of obstacleRows) {
            await client.query(
                `INSERT INTO obstacles (name, type, geom, ground_height, height, source, is_simulated, updated_at)
                 VALUES ($1, $2, ST_SetSRID(ST_GeomFromGeoJSON($3), 4326), $4, $5, 'simulated', TRUE, NOW())`,
                [o.name, o.type, o.geojson, o.groundHeight, o.height],
            );
        }

        for (const p of SIMULATED_TAKEOFF_PLACES) {
            await client.query(
                `INSERT INTO places (name, aliases, geom, type, source, updated_at)
                 VALUES ($1, $2::jsonb, ST_Force3D(ST_SetSRID(ST_MakePoint($3, $4), 4326)), 'takeoff', 'simulated', NOW())`,
                [p.name, JSON.stringify(p.aliases), p.lon, p.lat],
            );
        }

        await client.query('COMMIT');
        console.log(
            `✅ 模拟数据写入完成: no_fly_zones=${nfzRows.length}, obstacles=${obstacleRows.length}, takeoff_places=${SIMULATED_TAKEOFF_PLACES.length}`,
        );
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
        await pool.end();
    }
}

main().catch(err => {
    console.error('❌ 模拟数据生成失败:', err?.message || err);
    process.exit(1);
});
