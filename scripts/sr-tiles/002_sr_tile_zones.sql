-- 离线超分瓦片覆盖区索引表（PostgreSQL + PostGIS, 连接名: geo / 数据库: ai_route）
-- 说明：仅存区域元数据与覆盖多边形，瓦片图片本身保存在本地目录（或后续打包为 .mbtiles / .pmtiles / 对象存储）

CREATE TABLE IF NOT EXISTS sr_tile_zones (
    id              VARCHAR(64) PRIMARY KEY,
    name            VARCHAR(128) NOT NULL,
    geom            geometry(Polygon, 4326) NOT NULL,
    base_zoom       INT NOT NULL DEFAULT 18,
    min_zoom        INT NOT NULL DEFAULT 19,
    max_zoom        INT NOT NULL DEFAULT 20,
    tile_x0         INT,
    tile_x1         INT,
    tile_y0         INT,
    tile_y1         INT,
    count_z18       INT NOT NULL DEFAULT 0,
    count_z19       INT NOT NULL DEFAULT 0,
    count_z20       INT NOT NULL DEFAULT 0,
    model           VARCHAR(64) NOT NULL DEFAULT 'realesrgan-x4plus',
    status          VARCHAR(24) NOT NULL DEFAULT 'done',
    elapsed_sec     DOUBLE PRECISION,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sr_tile_zones_geom ON sr_tile_zones USING GIST (geom);
