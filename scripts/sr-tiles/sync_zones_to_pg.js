/**
 * 将本地 meta.json 中的超分覆盖区索引同步到 PostGIS (sr_tile_zones 表)
 * 复用项目已有 pg 依赖与 .env.development 配置
 *
 * 用法（在 my-nest 目录下）:
 *   node scripts/sr-tiles/sync_zones_to_pg.js
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DATA_DIR = path.resolve(process.env.SR_DATA_DIR || 'd:\\xuexi\\sr-test');
const META_PATH = path.join(DATA_DIR, 'meta.json');
const SQL_PATH = path.join(__dirname, '002_sr_tile_zones.sql');
const ENV_PATH = path.resolve(__dirname, '../../.env.development');

function readEnv(filePath) {
    const out = {};
    if (!fs.existsSync(filePath)) return out;
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
    return out;
}

async function main() {
    if (!fs.existsSync(META_PATH)) {
        throw new Error(`未找到索引文件: ${META_PATH}`);
    }
    const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
    const zones = Array.isArray(meta.zones) ? meta.zones : [];
    if (zones.length === 0) {
        console.log('meta.json 中暂无 zones 记录，跳过同步。');
        return;
    }

    const env = readEnv(ENV_PATH);
    const pool = new Pool({
        host: process.env.PG_HOST || env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT || env.PG_PORT || 5432),
        user: process.env.PG_USERNAME || env.PG_USERNAME || 'postgres',
        password: process.env.PG_PASSWORD || env.PG_PASSWORD || '',
        database: process.env.PG_DATABASE || env.PG_DATABASE || 'ai_route',
    });

    try {
        await pool.query(fs.readFileSync(SQL_PATH, 'utf8'));

        for (const z of zones) {
            const b = z.bounds;
            const tr = z.tileRange || {};
            const c = z.counts || {};
            const wkt = `POLYGON((${b.west} ${b.south}, ${b.east} ${b.south}, ${b.east} ${b.north}, ${b.west} ${b.north}, ${b.west} ${b.south}))`;
            await pool.query(
                `INSERT INTO sr_tile_zones (
                    id, name, geom, base_zoom, min_zoom, max_zoom,
                    tile_x0, tile_x1, tile_y0, tile_y1,
                    count_z18, count_z19, count_z20,
                    model, status, elapsed_sec, updated_at
                 ) VALUES (
                    $1, $2, ST_GeomFromText($3, 4326), $4, $5, $6,
                    $7, $8, $9, $10,
                    $11, $12, $13,
                    $14, 'done', $15, NOW()
                 )
                 ON CONFLICT (id) DO UPDATE SET
                    name = EXCLUDED.name,
                    geom = EXCLUDED.geom,
                    base_zoom = EXCLUDED.base_zoom,
                    min_zoom = EXCLUDED.min_zoom,
                    max_zoom = EXCLUDED.max_zoom,
                    tile_x0 = EXCLUDED.tile_x0,
                    tile_x1 = EXCLUDED.tile_x1,
                    tile_y0 = EXCLUDED.tile_y0,
                    tile_y1 = EXCLUDED.tile_y1,
                    count_z18 = EXCLUDED.count_z18,
                    count_z19 = EXCLUDED.count_z19,
                    count_z20 = EXCLUDED.count_z20,
                    model = EXCLUDED.model,
                    status = 'done',
                    elapsed_sec = EXCLUDED.elapsed_sec,
                    updated_at = NOW()`,
                [
                    String(z.id),
                    String(z.name || z.id),
                    wkt,
                    Number(z.baseZoom || 18),
                    Number(z.minZoom || 19),
                    Number(z.maxZoom || 20),
                    tr.x0 ?? null,
                    tr.x1 ?? null,
                    tr.y0 ?? null,
                    tr.y1 ?? null,
                    Number(c.z18 || 0),
                    Number(c.z19 || 0),
                    Number(c.z20 || 0),
                    String(z.model || 'realesrgan-x4plus'),
                    z.elapsedSec ?? null,
                ],
            );
            console.log(`✅ 已同步超分区: ${z.id} (${z.name}) z19=${c.z19 || 0} z20=${c.z20 || 0}`);
        }
    } finally {
        await pool.end();
    }
}

main().catch(err => {
    console.error('❌ 同步失败:', err.message);
    process.exit(1);
});
