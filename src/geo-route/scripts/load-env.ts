import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';

/**
 * 简单读取 .env.<NODE_ENV> 并创建 PostGIS 连接池（不打印任何密码）
 */
export function loadEnvFile(): void {
    const envName = process.env.NODE_ENV || 'development';
    const envPath = path.resolve(process.cwd(), `.env.${envName}`);
    if (!fs.existsSync(envPath)) return;

    const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (process.env[key] === undefined) {
            process.env[key] = val;
        }
    }
}

export function createGeoPool(): Pool {
    loadEnvFile();
    const password = process.env.PG_PASSWORD;
    if (!password) {
        throw new Error('缺少 PG_PASSWORD 环境变量，请先在 .env.development 中配置本机 PostgreSQL 密码');
    }
    return new Pool({
        host: process.env.PG_HOST || '127.0.0.1',
        port: Number(process.env.PG_PORT || 5432),
        user: process.env.PG_USERNAME || 'postgres',
        password,
        database: process.env.PG_DATABASE || 'ai_route',
        max: 4,
    });
}
