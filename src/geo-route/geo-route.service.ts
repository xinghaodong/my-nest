import { Inject, Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GEO_DATA_SOURCE } from './geo-route.constants';

export type GeoLayerName = 'no_fly_zones' | 'obstacles' | 'roads' | 'places' | 'corridors';

const ALLOWED_LAYERS: GeoLayerName[] = ['no_fly_zones', 'obstacles', 'roads', 'places', 'corridors'];

@Injectable()
export class GeoRouteService implements OnModuleDestroy {
    private readonly logger = new Logger(GeoRouteService.name);

    constructor(
        @Inject(GEO_DATA_SOURCE)
        private readonly geoDataSource: DataSource | null,
    ) {}

    async onModuleDestroy() {
        if (this.geoDataSource?.isInitialized) {
            await this.geoDataSource.destroy();
            this.logger.log('PostGIS (geo) 数据源连接已关闭');
        }
    }

    private ensureConnected(): DataSource {
        if (!this.geoDataSource || !this.geoDataSource.isInitialized) {
            throw new ServiceUnavailableException(
                'PostGIS (geo) 数据源未连接：请在 .env.development 中配置 PG_PASSWORD 并确保 PG_ENABLED=true，且已创建 ai_route 库与 postgis 扩展',
            );
        }
        return this.geoDataSource;
    }

    async getHealth() {
        if (!this.geoDataSource || !this.geoDataSource.isInitialized) {
            return {
                connected: false,
                database: null,
                postgisVersion: null,
                message: '未连接：请检查 .env.development 中的 PG_ENABLED 与 PG_PASSWORD 配置',
            };
        }

        const ds = this.geoDataSource;
        const dbRow = await ds.query(`SELECT current_database() AS db`);
        let postgisVersion: string | null = null;
        try {
            const pgisRow = await ds.query(`SELECT PostGIS_Full_Version() AS version`);
            postgisVersion = pgisRow?.[0]?.version ?? null;
        } catch {
            postgisVersion = null;
        }

        const counts: Record<string, number | null> = {};
        for (const table of ALLOWED_LAYERS) {
            try {
                const row = await ds.query(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
                counts[table] = row?.[0]?.cnt ?? 0;
            } catch {
                counts[table] = null; // 尚未执行建表脚本
            }
        }

        return {
            connected: true,
            database: dbRow?.[0]?.db ?? null,
            postgisVersion,
            counts,
        };
    }

    async getLayers(rawTypes?: string, simplifyTol = 0.00005) {
        const ds = this.ensureConnected();
        const tol = Number.isFinite(simplifyTol) && simplifyTol >= 0 ? Math.min(simplifyTol, 0.01) : 0.00005;

        const requested = rawTypes
            ? rawTypes
                  .split(',')
                  .map(s => s.trim())
                  .filter((s): s is GeoLayerName => ALLOWED_LAYERS.includes(s as GeoLayerName))
            : (['no_fly_zones', 'obstacles', 'roads', 'places'] as GeoLayerName[]);

        const layers: Record<string, { type: 'FeatureCollection'; features: any[] }> = {};
        let hasSimulated = false;
        let latestUpdatedAt: string | null = null;

        const trackMeta = (rows: any[]) => {
            for (const r of rows) {
                if (r.is_simulated) hasSimulated = true;
                if (r.updated_at) {
                    const iso = new Date(r.updated_at).toISOString();
                    if (!latestUpdatedAt || iso > latestUpdatedAt) {
                        latestUpdatedAt = iso;
                    }
                }
            }
        };

        for (const name of requested) {
            let rows: any[] = [];
            if (name === 'no_fly_zones') {
                rows = await ds.query(
                    `SELECT id, name, min_height, max_height, height_mode, level, source, is_simulated, updated_at,
                            ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom, $1)) AS geojson
                     FROM no_fly_zones`,
                    [tol],
                );
            } else if (name === 'obstacles') {
                rows = await ds.query(
                    `SELECT id, name, type, ground_height, height, top_height, source, is_simulated, updated_at,
                            ST_AsGeoJSON(
                                CASE
                                    WHEN GeometryType(geom) IN ('POLYGON', 'MULTIPOLYGON', 'LINESTRING', 'MULTILINESTRING')
                                    THEN ST_SimplifyPreserveTopology(geom, $1)
                                    ELSE geom
                                END
                            ) AS geojson
                     FROM obstacles`,
                    [tol],
                );
            } else if (name === 'roads') {
                // 严禁对 3D LineStringZ 做纯 2D ST_SimplifyPreserveTopology，否则会吞掉长直线上的 DEM 高程起伏点导致穿地截断
                rows = await ds.query(
                    `SELECT id, name, name_zh, road_class, source, updated_at,
                            ST_AsGeoJSON(geom) AS geojson
                     FROM roads`,
                );
            } else if (name === 'places') {
                rows = await ds.query(
                    `SELECT id, name, aliases, type, source, updated_at,
                            ST_AsGeoJSON(geom) AS geojson
                     FROM places`,
                );
            } else if (name === 'corridors') {
                rows = await ds.query(
                    `SELECT id, name, width, min_height, max_height, source, is_simulated, updated_at,
                            ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom, $1)) AS geojson
                     FROM corridors`,
                    [tol],
                );
            }

            trackMeta(rows);
            layers[name] = {
                type: 'FeatureCollection',
                features: rows.map(row => {
                    const { geojson, ...props } = row;
                    return {
                        type: 'Feature',
                        id: String(props.id),
                        geometry: geojson ? JSON.parse(geojson) : null,
                        properties: props,
                    };
                }),
            };
        }

        return {
            crs: 'EPSG:4326',
            heightDatum: 'HAE',
            hasSimulated,
            dataVersion: latestUpdatedAt || 'empty',
            layers,
        };
    }
}
