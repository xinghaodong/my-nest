/**
 * 一次性数据迁移脚本：将本地 MySQL 业务表全量迁移到 PostgreSQL（默认 ai_route）
 * - 仅迁移 MySQL 业务表，绝不触碰 PostGIS 空间表（corridors / no_fly_zones / obstacles / places / roads / sr_tile_zones）
 * - 自动处理 camelCase 列名、boolean (0/1)、json/jsonb、零值时间、外键顺序及自增序列 setval
 * - 幂等可重跑：先清空目标业务表再全量导入，最后逐表校验行数
 *
 * 使用步骤：
 *   1. 先以 DB_TYPE=postgres 启动一次 NestJS（或 synchronize 建好全部业务表结构）
 *   2. 在 my-nest 目录下执行：node scripts/migrate-mysql-to-pg.js
 */
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { Pool } = require('pg');

const ENV_PATH = path.resolve(__dirname, '../.env.development');
const POSTGIS_PROTECTED_TABLES = new Set([
    'corridors',
    'no_fly_zones',
    'obstacles',
    'places',
    'roads',
    'sr_tile_zones',
    'spatial_ref_sys',
    'geometry_columns',
    'geography_columns',
]);

function readEnv(filePath) {
    const out = {};
    if (!fs.existsSync(filePath)) return out;
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq > 0) out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    return out;
}

function qIdent(name) {
    return `"${String(name).replace(/"/g, '""')}"`;
}

function convertValue(val, colMeta) {
    if (val === undefined || val === null) return null;

    const dt = String(colMeta.data_type || '').toLowerCase();
    const udt = String(colMeta.udt_name || '').toLowerCase();

    if (dt === 'boolean' || udt === 'bool') {
        if (typeof val === 'boolean') return val;
        if (Buffer.isBuffer(val)) return val[0] !== 0;
        if (typeof val === 'number') return val !== 0;
        const s = String(val).trim().toLowerCase();
        return s === '1' || s === 'true' || s === 't' || s === 'yes';
    }

    if (dt === 'json' || dt === 'jsonb' || udt === 'json' || udt === 'jsonb') {
        if (typeof val === 'string') {
            const trimmed = val.trim();
            if (!trimmed) return null;
            try {
                // 校验为合法 JSON，避免写入损坏文本
                return JSON.stringify(JSON.parse(trimmed));
            } catch {
                return JSON.stringify(val);
            }
        }
        return JSON.stringify(val);
    }

    if (dt.includes('timestamp') || dt === 'date') {
        if (val instanceof Date) {
            return Number.isNaN(val.getTime()) ? null : val;
        }
        const s = String(val).trim();
        if (!s || s.startsWith('0000-00-00')) return null;
        return val;
    }

    if (Buffer.isBuffer(val) && !dt.includes('bytea')) {
        return val.toString('utf8');
    }

    return val;
}

async function main() {
    const env = readEnv(ENV_PATH);

    const mc = await mysql.createConnection({
        host: process.env.MYSQL_HOST || env.DB_HOST || '127.0.0.1',
        port: Number(process.env.MYSQL_PORT || env.DB_PORT || 3306),
        user: process.env.MYSQL_USER || env.DB_USERNAME || 'root',
        password: process.env.MYSQL_PASSWORD || env.DB_PASSWORD || '',
        database: process.env.MYSQL_DATABASE || env.DB_DATABASE || 'nestdatabase',
        dateStrings: false,
    });

    const pool = new Pool({
        host: process.env.PG_HOST || env.PG_HOST || '127.0.0.1',
        port: Number(process.env.PG_PORT || env.PG_PORT || 5432),
        user: process.env.PG_USERNAME || env.PG_USERNAME || 'postgres',
        password: process.env.PG_PASSWORD || env.PG_PASSWORD || '',
        database: process.env.PG_DATABASE || env.PG_DATABASE || 'ai_route',
    });

    const client = await pool.connect();

    try {
        const [mTableRows] = await mc.query('SHOW TABLES');
        const mysqlTables = mTableRows.map(r => Object.values(r)[0]);

        const pgTableRes = await client.query(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
        );
        const pgTableSet = new Set(pgTableRes.rows.map(r => r.table_name));

        // 仅迁移双方都存在的非 PostGIS 业务表
        const tablesToMigrate = mysqlTables.filter(t => pgTableSet.has(t) && !POSTGIS_PROTECTED_TABLES.has(t));
        const skippedTables = mysqlTables.filter(t => !pgTableSet.has(t) && !POSTGIS_PROTECTED_TABLES.has(t));

        if (skippedTables.length > 0) {
            console.log('⚠️ MySQL 中存在但 PG 中尚未建表（已跳过）:', skippedTables.join(', '));
        }

        // 获取 PG 表列元数据（大小写敏感映射）
        const colMapByTable = new Map();
        for (const tbl of tablesToMigrate) {
            const colRes = await client.query(
                `SELECT column_name, data_type, udt_name, column_default
                 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = $1
                 ORDER BY ordinal_position`,
                [tbl],
            );
            const lowerMap = new Map();
            for (const c of colRes.rows) {
                lowerMap.set(c.column_name.toLowerCase(), c);
            }
            colMapByTable.set(tbl, { cols: colRes.rows, lowerMap });
        }

        await client.query('BEGIN');
        let replicaDisabled = false;
        try {
            await client.query(`SET LOCAL session_replication_role = 'replica'`);
            replicaDisabled = true;
        } catch {
            console.warn('⚠️ 非超级用户无法设置 session_replication_role=replica，改为按默认约束顺序导入');
        }

        // 先一次性清空待迁移业务表
        if (tablesToMigrate.length > 0) {
            const truncList = tablesToMigrate.map(t => `public.${qIdent(t)}`).join(', ');
            await client.query(`TRUNCATE TABLE ${truncList} RESTART IDENTITY CASCADE`);
        }

        const report = [];
        for (const tbl of tablesToMigrate) {
            const [rows] = await mc.query(`SELECT * FROM \`${tbl}\``);
            const { lowerMap } = colMapByTable.get(tbl);

            if (rows.length === 0) {
                report.push({ table: tbl, mysqlRows: 0, pgRows: 0, status: 'OK' });
                continue;
            }

            // 匹配两边共有的列
            const sampleKeys = Object.keys(rows[0]);
            const matchedCols = [];
            for (const mk of sampleKeys) {
                const pgCol = lowerMap.get(mk.toLowerCase());
                if (pgCol) matchedCols.push({ mysqlKey: mk, pgCol });
            }

            if (matchedCols.length === 0) {
                report.push({ table: tbl, mysqlRows: rows.length, pgRows: 0, status: 'NO_COMMON_COLS' });
                continue;
            }

            const pgColNamesSql = matchedCols.map(c => qIdent(c.pgCol.column_name)).join(', ');
            const batchSize = 200;
            for (let start = 0; start < rows.length; start += batchSize) {
                const slice = rows.slice(start, start + batchSize);
                const params = [];
                const valueTuples = [];
                for (const row of slice) {
                    const placeholders = [];
                    for (const { mysqlKey, pgCol } of matchedCols) {
                        params.push(convertValue(row[mysqlKey], pgCol));
                        placeholders.push(`$${params.length}`);
                    }
                    valueTuples.push(`(${placeholders.join(', ')})`);
                }
                const sql = `INSERT INTO public.${qIdent(tbl)} (${pgColNamesSql}) VALUES ${valueTuples.join(', ')}`;
                await client.query(sql, params);
            }

            const cntRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.${qIdent(tbl)}`);
            const pgRows = cntRes.rows[0].cnt;
            report.push({
                table: tbl,
                mysqlRows: rows.length,
                pgRows,
                status: pgRows === rows.length ? 'OK' : 'MISMATCH',
            });
        }

        // 重置所有涉及到的自增序列
        for (const tbl of tablesToMigrate) {
            const { cols } = colMapByTable.get(tbl);
            for (const c of cols) {
                if (c.column_default && String(c.column_default).includes('nextval(')) {
                    const seqRes = await client.query(`SELECT pg_get_serial_sequence($1, $2) AS seq`, [
                        `public.${tbl}`,
                        c.column_name,
                    ]);
                    const seqName = seqRes.rows[0]?.seq;
                    if (seqName) {
                        const maxRes = await client.query(
                            `SELECT COALESCE(MAX(${qIdent(c.column_name)}), 0)::bigint AS max_id FROM public.${qIdent(tbl)}`,
                        );
                        const maxId = Number(maxRes.rows[0].max_id);
                        if (maxId > 0) {
                            await client.query(`SELECT setval($1, $2, true)`, [seqName, maxId]);
                        } else {
                            await client.query(`SELECT setval($1, 1, false)`, [seqName]);
                        }
                    }
                }
            }
        }

        if (replicaDisabled) {
            await client.query(`SET LOCAL session_replication_role = 'origin'`);
        }

        await client.query('COMMIT');
        console.log('\n=== 数据迁移校验报告 ===');
        console.table(report);

        const failed = report.filter(r => r.status !== 'OK');
        if (failed.length > 0) {
            console.error('❌ 存在行数不一致或异常的表:', failed);
            process.exitCode = 1;
        } else {
            console.log(`✅ 全部 ${report.length} 张业务表迁移完成且行数 100% 一致！`);
        }
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('❌ 迁移失败，已回滚:', err);
        process.exitCode = 1;
    } finally {
        client.release();
        await mc.end();
        await pool.end();
    }
}

main();
