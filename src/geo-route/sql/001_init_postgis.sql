-- =============================================================================
-- AI 航线规划空间库初始化脚本 (PostgreSQL 18 + PostGIS 3.7)
-- 目标数据库: ai_route
-- 坐标系约定: 水平统一 WGS84 (EPSG:4326); 垂直地面/顶高统一 ASL 正高 (米)
-- 执行方式: 在连接到 ai_route 数据库后执行本脚本
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS postgis;

-- 1. 禁飞区表 (no_fly_zones)
CREATE TABLE IF NOT EXISTS no_fly_zones (
    id              BIGSERIAL PRIMARY KEY,
    name            VARCHAR(128) NOT NULL,
    geom            geometry(Polygon, 4326) NOT NULL,
    min_height      DOUBLE PRECISION NOT NULL DEFAULT 0,
    max_height      DOUBLE PRECISION NOT NULL DEFAULT 500,
    height_mode     VARCHAR(20) NOT NULL DEFAULT 'ASL',
    level           VARCHAR(20) NOT NULL DEFAULT 'forbidden', -- forbidden / restricted / warning
    source          VARCHAR(50) NOT NULL DEFAULT 'simulated',
    is_simulated    BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_no_fly_zones_geom ON no_fly_zones USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_no_fly_zones_level ON no_fly_zones (level);

-- 2. 障碍物表 (obstacles)
-- top_height 由 ground_height + height 自动计算，规划与校验统一比较顶高 (ASL)
CREATE TABLE IF NOT EXISTS obstacles (
    id              BIGSERIAL PRIMARY KEY,
    name            VARCHAR(128) NOT NULL,
    type            VARCHAR(30) NOT NULL DEFAULT 'building', -- building / tower / line / terrain / other
    geom            geometry(Geometry, 4326) NOT NULL,
    ground_height   DOUBLE PRECISION NOT NULL DEFAULT 0,
    height          DOUBLE PRECISION NOT NULL DEFAULT 0,
    top_height      DOUBLE PRECISION GENERATED ALWAYS AS (ground_height + height) STORED,
    source          VARCHAR(50) NOT NULL DEFAULT 'simulated',
    is_simulated    BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_obstacles_geom ON obstacles USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_obstacles_type ON obstacles (type);

-- 3. 路网表 (roads, OSM 太原导入，原生 3D LineStringZ 存储 WGS84 HAE)
CREATE TABLE IF NOT EXISTS roads (
    id              BIGSERIAL PRIMARY KEY,
    name            VARCHAR(128),
    name_zh         VARCHAR(128),
    geom            geometry(LineStringZ, 4326) NOT NULL,
    road_class      VARCHAR(40) NOT NULL DEFAULT 'unclassified',
    source          VARCHAR(50) NOT NULL DEFAULT 'osm',
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_roads_geom ON roads USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_roads_name ON roads (name);
CREATE INDEX IF NOT EXISTS idx_roads_name_zh ON roads (name_zh);

-- 4. 地点库 (places, OSM 地名 + 自维护常用起降点，原生 3D PointZ 存储 WGS84 HAE)
CREATE TABLE IF NOT EXISTS places (
    id              BIGSERIAL PRIMARY KEY,
    name            VARCHAR(128) NOT NULL,
    aliases         JSONB NOT NULL DEFAULT '[]'::jsonb,
    geom            geometry(PointZ, 4326) NOT NULL,
    type            VARCHAR(30) NOT NULL DEFAULT 'landmark', -- takeoff / school / hospital / station / landmark / other
    source          VARCHAR(50) NOT NULL DEFAULT 'osm',      -- osm / manual / simulated
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_places_geom ON places USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_places_name ON places (name);
CREATE INDEX IF NOT EXISTS idx_places_type ON places (type);
CREATE INDEX IF NOT EXISTS idx_places_aliases_gin ON places USING GIN (aliases);

-- 5. 可飞航路走廊表 (corridors, 可选，第三期启用)
CREATE TABLE IF NOT EXISTS corridors (
    id              BIGSERIAL PRIMARY KEY,
    name            VARCHAR(128) NOT NULL,
    geom            geometry(LineString, 4326) NOT NULL,
    width           DOUBLE PRECISION NOT NULL DEFAULT 100,
    min_height      DOUBLE PRECISION NOT NULL DEFAULT 50,
    max_height      DOUBLE PRECISION NOT NULL DEFAULT 300,
    source          VARCHAR(50) NOT NULL DEFAULT 'manual',
    is_simulated    BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_corridors_geom ON corridors USING GIST (geom);
