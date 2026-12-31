import * as crypto from 'crypto';
import {
    BadRequestException,
    Inject,
    Injectable,
    Logger,
    OnModuleDestroy,
    ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GEO_DATA_SOURCE } from './geo-route.constants';
import { CachePlaceDto, ExportKmzDto, PlanRouteDto, ValidateRouteDto } from './dto/route-plan.dto';
import { MATRICE_4TD_PROFILE } from './planner/drone-profiles';
import {
    LonLat,
    computeBearingDeg,
    createLocalProjection,
    haversineDistanceM,
    segmentToSegmentDist,
} from './planner/geo-math';
import { SpatialNoFlyZone, SpatialObstacle, SpatialRoad, runAStarSegment } from './planner/astar-planner';
import { RouteWaypoint, validateRoute } from './planner/route-validator';
import { sanitizeWaypointActions } from './planner/waypoint-actions';
import { buildDjiWpmlKmz } from './planner/wpml-exporter';
import { ShanxiDemSampler } from './utils/dem-sampler';

const TAIYUAN_BBOX = {
    minLon: 111.5,
    maxLon: 113.15,
    minLat: 37.45,
    maxLat: 38.45,
};

@Injectable()
export class RoutePlannerService implements OnModuleDestroy {
    private readonly logger = new Logger(RoutePlannerService.name);
    private readonly demSampler = new ShanxiDemSampler();
    private demInitialized = false;

    constructor(
        @Inject(GEO_DATA_SOURCE)
        private readonly geoDataSource: DataSource | null,
    ) {}

    async onModuleDestroy() {
        await this.demSampler.close();
    }

    private ensureConnected(): DataSource {
        if (!this.geoDataSource || !this.geoDataSource.isInitialized) {
            throw new ServiceUnavailableException(
                'PostGIS (geo) 数据源未连接：请确认 .env.development 中 PG_ENABLED=true 且 PG_PASSWORD 正确',
            );
        }
        return this.geoDataSource;
    }

    private async sampleGroundAsl(lon: number, lat: number): Promise<number> {
        if (!this.demInitialized) {
            this.demInitialized = true;
            const ok = await this.demSampler.init();
            if (ok) {
                this.logger.log(`✅ 规划器已挂载本地 DEM: ${this.demSampler.demPath}`);
            } else {
                this.logger.warn(`⚠️ 未找到本地 DEM (${this.demSampler.demPath})，地面高程回退为 800m ASL`);
            }
        }
        const val = await this.demSampler.sampleAsl(lon, lat);
        return val !== null ? val : 800;
    }

    private toLineWkt(points: LonLat[]): string {
        if (points.length < 2) {
            const p = points[0];
            return `LINESTRING(${p.lon} ${p.lat}, ${p.lon + 0.0001} ${p.lat})`;
        }
        return `LINESTRING(${points.map(p => `${p.lon} ${p.lat}`).join(', ')})`;
    }

    private parsePolygonRing(geojsonStr: string): LonLat[] {
        const g = JSON.parse(geojsonStr);
        if (g.type === 'Polygon' && Array.isArray(g.coordinates?.[0])) {
            const ring = g.coordinates[0] as [number, number][];
            // 去掉首尾重复闭合点，算法层按闭合环处理
            const trimmed =
                ring.length > 3 &&
                ring[0][0] === ring[ring.length - 1][0] &&
                ring[0][1] === ring[ring.length - 1][1]
                    ? ring.slice(0, -1)
                    : ring;
            return trimmed.map(([lon, lat]) => ({ lon, lat }));
        }
        return [];
    }

    private async loadCorridorData(
        ds: DataSource,
        spinePoints: LonLat[],
        corridorWidthM: number,
        viaRoadNames: string[] = [],
    ): Promise<{
        noFlyZones: SpatialNoFlyZone[];
        obstacles: SpatialObstacle[];
        viaRoads: SpatialRoad[];
        isSimulated: boolean;
        dataVersion: string;
    }> {
        const wkt = this.toLineWkt(spinePoints);

        const [nfzRows, obsRows] = await Promise.all([
            ds.query(
                `SELECT id, name, level, min_height, max_height, is_simulated, updated_at,
                        ST_AsGeoJSON(geom) AS geojson
                 FROM no_fly_zones
                 WHERE ST_DWithin(geom::geography, ST_GeomFromText($1, 4326)::geography, $2)`,
                [wkt, corridorWidthM],
            ),
            ds.query(
                `SELECT id, name, type, ground_height, height, top_height, is_simulated, updated_at,
                        ST_AsGeoJSON(geom) AS geojson
                 FROM obstacles
                 WHERE ST_DWithin(geom::geography, ST_GeomFromText($1, 4326)::geography, $2)`,
                [wkt, corridorWidthM],
            ),
        ]);

        let viaRoads: SpatialRoad[] = [];
        const cleanNames = viaRoadNames.map(n => n.trim()).filter(Boolean);
        if (cleanNames.length > 0) {
            const roadRows = await ds.query(
                `SELECT id, COALESCE(name_zh, name) AS road_name, road_class,
                        ST_AsGeoJSON(geom) AS geojson
                 FROM roads
                 WHERE ST_DWithin(geom::geography, ST_GeomFromText($1, 4326)::geography, $2)
                   AND (
                       COALESCE(name_zh, '') ILIKE ANY($3)
                       OR COALESCE(name, '') ILIKE ANY($3)
                   )`,
                [wkt, corridorWidthM, cleanNames.map(n => `%${n}%`)],
            );
            viaRoads = roadRows
                .map((r: any) => {
                    const g = JSON.parse(r.geojson);
                    if (g.type !== 'LineString' || !Array.isArray(g.coordinates)) return null;
                    return {
                        id: String(r.id),
                        name: r.road_name || '',
                        roadClass: r.road_class || '',
                        coords: g.coordinates.map(([lon, lat]: [number, number]) => ({ lon, lat })),
                    };
                })
                .filter((x: SpatialRoad | null): x is SpatialRoad => x !== null);
        }

        let isSimulated = false;
        let latest = '';
        const bump = (row: any) => {
            if (row.is_simulated) isSimulated = true;
            if (row.updated_at) {
                const iso = new Date(row.updated_at).toISOString();
                if (iso > latest) latest = iso;
            }
        };

        const noFlyZones: SpatialNoFlyZone[] = nfzRows
            .map((r: any) => {
                bump(r);
                const ring = this.parsePolygonRing(r.geojson);
                if (ring.length < 3) return null;
                return {
                    id: String(r.id),
                    name: r.name,
                    level: r.level,
                    minHeightAsl: Number(r.min_height),
                    maxHeightAsl: Number(r.max_height),
                    isSimulated: Boolean(r.is_simulated),
                    ring,
                };
            })
            .filter((x: SpatialNoFlyZone | null): x is SpatialNoFlyZone => x !== null);

        const obstacles: SpatialObstacle[] = obsRows
            .map((r: any) => {
                bump(r);
                const g = JSON.parse(r.geojson);
                const base = {
                    id: String(r.id),
                    name: r.name,
                    type: r.type,
                    groundHeightAsl: Number(r.ground_height),
                    height: Number(r.height),
                    topHeightAsl: Number(r.top_height),
                    isSimulated: Boolean(r.is_simulated),
                };
                if (g.type === 'Point' && Array.isArray(g.coordinates)) {
                    return {
                        ...base,
                        kind: 'point' as const,
                        point: { lon: Number(g.coordinates[0]), lat: Number(g.coordinates[1]) },
                    };
                }
                if (g.type === 'Polygon') {
                    const ring = this.parsePolygonRing(r.geojson);
                    if (ring.length >= 3) {
                        return { ...base, kind: 'polygon' as const, ring };
                    }
                }
                return null;
            })
            .filter((x: SpatialObstacle | null): x is SpatialObstacle => x !== null);

        return {
            noFlyZones,
            obstacles,
            viaRoads,
            isSimulated,
            dataVersion: latest || 'empty',
        };
    }

    /**
     * 检测用户指定但最终航线未实际贴近的道路（全程最近距离 > thresholdM 或被走廊裁掉）
     */
    private findUnfollowedViaRoads(
        requestedRoads: string[],
        loadedRoads: SpatialRoad[],
        path: LonLat[],
        thresholdM = 100,
    ): string[] {
        const cleanNames = Array.from(new Set(requestedRoads.map(n => n.trim()).filter(Boolean)));
        if (cleanNames.length === 0 || path.length < 2) return [];

        const proj = createLocalProjection(path[0].lon, path[0].lat);
        const localPath = path.map(p => proj.toLocal(p));
        const localLoaded = loadedRoads.map(r => ({
            nameLower: (r.name || '').toLowerCase(),
            pts: r.coords.map(c => proj.toLocal(c)),
        }));

        const unfollowed: string[] = [];
        for (const name of cleanNames) {
            const target = name.toLowerCase();
            const matched = localLoaded.filter(r => r.nameLower.includes(target) && r.pts.length >= 2);
            if (matched.length === 0) {
                unfollowed.push(name);
                continue;
            }
            let near = false;
            outer: for (let i = 0; i < localPath.length - 1; i++) {
                const a = localPath[i];
                const b = localPath[i + 1];
                for (const road of matched) {
                    for (let j = 0; j < road.pts.length - 1; j++) {
                        if (segmentToSegmentDist(a, b, road.pts[j], road.pts[j + 1]) <= thresholdM) {
                            near = true;
                            break outer;
                        }
                    }
                }
            }
            if (!near) unfollowed.push(name);
        }
        return unfollowed;
    }

    async planRoute(dto: PlanRouteDto) {
        const profile = MATRICE_4TD_PROFILE;

        const heightMode: 'RELATIVE' | 'ASL' = dto.heightMode || 'RELATIVE';
        const cruiseHeight = dto.cruiseHeight ?? 120;
        const safetyMarginM = dto.safetyMargin ?? 30;
        const speed = Math.min(profile.maxHorizontalSpeedMps, dto.speed ?? profile.defaultCruiseSpeedMps);
        const viaPoints: LonLat[] = dto.viaPoints ?? [];
        const viaRoads: string[] = dto.viaRoads ?? [];

        const isClosedLoop =
            Boolean(dto.returnToHome) ||
            !dto.to ||
            haversineDistanceM(dto.from, dto.to) < 5;

        if (isClosedLoop && viaPoints.length === 0) {
            throw new BadRequestException(
                '机巢闭环模式请至少添加 1 个巡检目标点，或关闭闭环并选择不同终点',
            );
        }

        const effectiveTo: LonLat = isClosedLoop ? dto.from : (dto.to as LonLat);
        const rawSpine: LonLat[] = [dto.from, ...viaPoints, effectiveTo];
        const spine: LonLat[] = [];
        for (const pt of rawSpine) {
            if (spine.length === 0 || haversineDistanceM(spine[spine.length - 1], pt) >= 1) {
                spine.push(pt);
            }
        }
        if (spine.length < 2) {
            throw new BadRequestException('起终点与途经点重合，无法生成有效航线');
        }
        const ds = this.ensureConnected();
        let totalSpineM = 0;
        for (let i = 0; i < spine.length - 1; i++) {
            totalSpineM += haversineDistanceM(spine[i], spine[i + 1]);
        }

        const takeoffGroundAsl = await this.sampleGroundAsl(dto.from.lon, dto.from.lat);
        const baseFlightAsl = heightMode === 'ASL' ? cruiseHeight : takeoffGroundAsl + cruiseHeight;

        if (heightMode === 'ASL' && baseFlightAsl < takeoffGroundAsl + profile.groundClearanceM) {
            throw new BadRequestException(
                `当前为正高 ASL 模式，设定高度 ${Math.round(cruiseHeight)}m 低于起飞点最低安全正高 ${Math.round(
                    takeoffGroundAsl + profile.groundClearanceM,
                )}m（起飞点地面海拔约 ${Math.round(takeoffGroundAsl)}m）。请切换为「相对起飞」模式或提高正高值后重试`,
            );
        }

        const baseCorridorWidth = Math.max(1000, Math.min(5000, totalSpineM * 0.35));
        const attempts = [baseCorridorWidth, Math.min(8000, baseCorridorWidth * 2)];

        let finalPath: LonLat[] = [];
        let chosenMeta: {
            corridorWidthM: number;
            gridStepM: number;
            expandedNodes: number;
            cols: number;
            rows: number;
            viaRoadSegmentsUsed: number;
        } | null = null;
        let lastBlockingNames: string[] = [];
        let failedSegIdx = -1;
        let corridorData: Awaited<ReturnType<RoutePlannerService['loadCorridorData']>> | null = null;

        for (const width of attempts) {
            corridorData = await this.loadCorridorData(ds, spine, width, viaRoads);
            const stitched: LonLat[] = [];
            let failed = false;
            let totalExpanded = 0;
            let usedStep = 0;
            let maxCols = 0;
            let maxRows = 0;

            for (let i = 0; i < spine.length - 1; i++) {
                const segRes = runAStarSegment({
                    from: spine[i],
                    to: spine[i + 1],
                    flightAsl: baseFlightAsl,
                    safetyMarginM,
                    verticalSafetyMarginM: profile.verticalSafetyMarginM,
                    gridStepM: dto.gridStep,
                    corridorWidthM: width,
                    avoidWarningZones: Boolean(dto.avoidWarningZones),
                    noFlyZones: corridorData.noFlyZones,
                    obstacles: corridorData.obstacles,
                    viaRoads: corridorData.viaRoads,
                });

                totalExpanded += segRes.expandedNodes;
                usedStep = Math.max(usedStep, segRes.gridStepM);
                maxCols = Math.max(maxCols, segRes.cols);
                maxRows = Math.max(maxRows, segRes.rows);

                if (segRes.path.length < 2) {
                    failed = true;
                    failedSegIdx = i;
                    lastBlockingNames = segRes.blockingZoneNames;
                    break;
                }

                if (i === 0) stitched.push(...segRes.path);
                else stitched.push(...segRes.path.slice(1));
            }

            if (!failed && stitched.length >= 2) {
                finalPath = stitched;
                chosenMeta = {
                    corridorWidthM: Math.round(width),
                    gridStepM: usedStep,
                    expandedNodes: totalExpanded,
                    cols: maxCols,
                    rows: maxRows,
                    viaRoadSegmentsUsed: corridorData.viaRoads.length,
                };
                break;
            }
        }

        if (finalPath.length < 2 || !corridorData || !chosenMeta) {
            const segLabel =
                failedSegIdx >= 0
                    ? `航段 ${failedSegIdx + 1}→${failedSegIdx + 2} (${Math.round(baseFlightAsl)}m ASL)`
                    : `${Math.round(baseFlightAsl)}m ASL`;
            const detail =
                lastBlockingNames.length > 0
                    ? `${segLabel}，阻塞要素: ${Array.from(new Set(lastBlockingNames)).join('、')}`
                    : `${segLabel}，走廊范围与高度层内无满足安全余量的通行路径`;
            throw new BadRequestException(`未找到合规航线（${detail}）。请调整起终点、巡航高度或安全余量后重试`);
        }

        // 组装航点 + DEM 高度剖面 + 航向角
        const waypoints: RouteWaypoint[] = [];
        for (let i = 0; i < finalPath.length; i++) {
            const pt = finalPath[i];
            const groundAsl = await this.sampleGroundAsl(pt.lon, pt.lat);
            const aslHeight = Number(Math.max(baseFlightAsl, groundAsl + profile.groundClearanceM).toFixed(2));
            const altitude =
                heightMode === 'ASL' ? aslHeight : Number((aslHeight - takeoffGroundAsl).toFixed(2));
            const heading = i < finalPath.length - 1 ? computeBearingDeg(pt, finalPath[i + 1]) : waypoints[i - 1]?.heading ?? 0;

            waypoints.push({
                seq: i + 1,
                lon: pt.lon,
                lat: pt.lat,
                altitude,
                aslHeight,
                heightMode,
                speed,
                heading,
                groundAsl,
                actions: [],
            });
        }

        const coverageNote = `太原主城区（OSM 路网/地标 + 本地 12.5m DEM + 模拟禁飞区 ${corridorData.noFlyZones.length} 个 / 障碍物 ${corridorData.obstacles.length} 个）`;
        const validationReport = validateRoute({
            waypoints,
            noFlyZones: corridorData.noFlyZones,
            obstacles: corridorData.obstacles,
            safetyMarginM,
            profile,
            dataVersion: corridorData.dataVersion,
            isSimulated: corridorData.isSimulated,
            coverageNote,
        });

        const inputHash = crypto
            .createHash('sha256')
            .update(
                JSON.stringify({
                    from: dto.from,
                    to: effectiveTo,
                    returnToHome: isClosedLoop,
                    viaPoints,
                    viaRoads,
                    cruiseHeight,
                    heightMode,
                    safetyMarginM,
                    speed,
                    dataVersion: corridorData.dataVersion,
                }),
            )
            .digest('hex')
            .slice(0, 16);

        const unfollowedViaRoads = this.findUnfollowedViaRoads(viaRoads, corridorData.viaRoads, finalPath, 100);

        return {
            inputHash,
            returnToHome: isClosedLoop,
            takeoffGroundAsl,
            heightMode,
            cruiseHeight,
            safetyMarginM,
            droneProfile: profile.id,
            gridMeta: chosenMeta,
            unfollowedViaRoads,
            waypoints,
            validationReport,
        };
    }

    async validateExistingRoute(dto: ValidateRouteDto) {
        const ds = this.ensureConnected();
        const profile = MATRICE_4TD_PROFILE;
        const heightMode: 'RELATIVE' | 'ASL' = dto.heightMode || dto.waypoints[0]?.heightMode || 'RELATIVE';
        const safetyMarginM = dto.safetyMargin ?? 30;
        const defaultSpeed = Math.min(profile.maxHorizontalSpeedMps, dto.speed ?? profile.defaultCruiseSpeedMps);

        const takeoffGroundAsl = await this.sampleGroundAsl(dto.waypoints[0].lon, dto.waypoints[0].lat);

        const waypoints: RouteWaypoint[] = [];
        for (let i = 0; i < dto.waypoints.length; i++) {
            const w = dto.waypoints[i];
            const groundAsl = await this.sampleGroundAsl(w.lon, w.lat);
            const mode = w.heightMode || heightMode;
            const aslHeight =
                w.aslHeight !== undefined
                    ? Number(w.aslHeight)
                    : mode === 'ASL'
                      ? Number(w.altitude)
                      : Number((takeoffGroundAsl + Number(w.altitude)).toFixed(2));
            const altitude =
                mode === 'ASL' ? aslHeight : Number((aslHeight - takeoffGroundAsl).toFixed(2));
            const heading =
                i < dto.waypoints.length - 1
                    ? computeBearingDeg(w, dto.waypoints[i + 1])
                    : waypoints[i - 1]?.heading ?? 0;

            waypoints.push({
                seq: i + 1,
                lon: Number(w.lon.toFixed(7)),
                lat: Number(w.lat.toFixed(7)),
                altitude,
                aslHeight,
                heightMode: mode,
                speed: w.speed ?? defaultSpeed,
                heading,
                groundAsl,
                actions: sanitizeWaypointActions(w.actions),
            });
        }

        const spine: LonLat[] = waypoints.map(w => ({ lon: w.lon, lat: w.lat }));
        let totalLen = 0;
        for (let i = 0; i < spine.length - 1; i++) totalLen += haversineDistanceM(spine[i], spine[i + 1]);
        const corridorWidth = Math.max(500, Math.min(3000, totalLen * 0.25));

        const corridorData = await this.loadCorridorData(ds, spine, corridorWidth, []);
        const coverageNote = `微调复核范围（走廊 ±${Math.round(corridorWidth)}m，禁飞区 ${corridorData.noFlyZones.length} 个 / 障碍物 ${corridorData.obstacles.length} 个）`;
        const validationReport = validateRoute({
            waypoints,
            noFlyZones: corridorData.noFlyZones,
            obstacles: corridorData.obstacles,
            safetyMarginM,
            profile,
            dataVersion: corridorData.dataVersion,
            isSimulated: corridorData.isSimulated,
            coverageNote,
        });

        return {
            takeoffGroundAsl,
            waypoints,
            validationReport,
        };
    }

    /**
     * 导出 DJI Matrice 4TD WPML 1.0.6 (.kmz)
     * 安全红线：导出前强制重新执行全维度合规校验，任一阻断错误直接 HTTP 400 拒绝导出；
     *           包含模拟禁飞区/障碍物数据时文件名自动追加 `模拟.kmz`（不含下划线/特殊符号，兼容司空 2 导入）。
     */
    async exportKmz(dto: ExportKmzDto) {
        const result = await this.validateExistingRoute(dto);
        if (!result.validationReport.passed) {
            throw new BadRequestException({
                message: '航线未通过服务端合规校验，已禁止导出 KMZ',
                errors: result.validationReport.errors,
            });
        }

        const kmz = buildDjiWpmlKmz({
            routeName: dto.routeName || 'M4TDRoute',
            takeoffGroundHae: result.takeoffGroundAsl,
            waypoints: result.waypoints,
            report: result.validationReport,
            globalSpeed: dto.speed,
        });

        return {
            buffer: kmz.buffer,
            fileName: kmz.fileName,
            isSimulated: result.validationReport.isSimulated,
            waypointCount: result.waypoints.length,
            totalDistanceM: result.validationReport.totalDistanceM,
        };
    }

    async searchPlaces(keyword?: string, type?: string, limit = 50) {
        const ds = this.ensureConnected();
        const safeLimit = Math.min(200, Math.max(1, limit || 50));
        const params: any[] = [];
        const conds: string[] = [];

        if (keyword && keyword.trim()) {
            params.push(`%${keyword.trim()}%`);
            const idx = params.length;
            conds.push(`(name ILIKE $${idx} OR aliases::text ILIKE $${idx})`);
        }
        if (type && type.trim()) {
            params.push(type.trim());
            conds.push(`type = $${params.length}`);
        }
        params.push(safeLimit);

        const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
        const rows = await ds.query(
            `SELECT id, name, aliases, type, source,
                    ST_X(geom) AS lon, ST_Y(geom) AS lat
             FROM places
             ${whereSql}
             ORDER BY CASE WHEN type = 'takeoff' THEN 0 ELSE 1 END, id ASC
             LIMIT $${params.length}`,
            params,
        );
        return rows.map((r: any) => ({
            id: String(r.id),
            name: r.name,
            aliases: r.aliases || [],
            type: r.type,
            source: r.source,
            lon: Number(r.lon),
            lat: Number(r.lat),
        }));
    }

    async cachePlace(dto: CachePlaceDto) {
        const name = String(dto.name || '').trim();
        if (!name) {
            throw new BadRequestException('地点名称不能为空');
        }
        if (
            !Number.isFinite(dto.lon) ||
            !Number.isFinite(dto.lat) ||
            dto.lon < TAIYUAN_BBOX.minLon ||
            dto.lon > TAIYUAN_BBOX.maxLon ||
            dto.lat < TAIYUAN_BBOX.minLat ||
            dto.lat > TAIYUAN_BBOX.maxLat
        ) {
            throw new BadRequestException('仅支持缓存太原市范围内的地点坐标');
        }

        const ds = this.ensureConnected();

        const existingRows = await ds.query(
            `SELECT id, name, aliases, type, source,
                    ST_X(geom) AS lon, ST_Y(geom) AS lat
             FROM places
             WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
               AND ST_DWithin(
                   geom::geography,
                   ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
                   500
               )
             ORDER BY id ASC
             LIMIT 1`,
            [name, dto.lon, dto.lat],
        );
        if (existingRows.length > 0) {
            const r = existingRows[0];
            return {
                id: String(r.id),
                name: r.name,
                aliases: Array.isArray(r.aliases) ? r.aliases : [],
                type: r.type,
                source: r.source,
                lon: Number(r.lon),
                lat: Number(r.lat),
                cached: false,
            };
        }

        const aliasSet = new Set<string>();
        if (Array.isArray(dto.aliases)) {
            for (const a of dto.aliases) {
                const trimmed = String(a || '').trim();
                if (trimmed && trimmed !== name) aliasSet.add(trimmed);
            }
        }
        const address = String(dto.address || '').trim();
        if (address && address !== name) aliasSet.add(address);
        const aliases = Array.from(aliasSet).slice(0, 6);
        const type = dto.type || 'poi';
        const source = dto.source || 'tianditu';

        const z = await this.sampleGroundAsl(dto.lon, dto.lat);
        const insertedRows = await ds.query(
            `INSERT INTO places (name, aliases, geom, type, source)
             VALUES ($1, $2::jsonb, ST_SetSRID(ST_MakePoint($3, $4, $5), 4326), $6, $7)
             RETURNING id, name, aliases, type, source, ST_X(geom) AS lon, ST_Y(geom) AS lat`,
            [name, JSON.stringify(aliases), dto.lon, dto.lat, z, type, source],
        );
        const r = insertedRows[0];
        return {
            id: String(r.id),
            name: r.name,
            aliases: Array.isArray(r.aliases) ? r.aliases : [],
            type: r.type,
            source: r.source,
            lon: Number(r.lon),
            lat: Number(r.lat),
            cached: true,
        };
    }

    async searchRoads(keyword?: string, limit = 40) {
        const ds = this.ensureConnected();
        const safeLimit = Math.min(100, Math.max(1, limit || 40));
        const params: any[] = [];
        let whereSql = `WHERE COALESCE(name_zh, name, '') <> ''`;
        if (keyword && keyword.trim()) {
            params.push(`%${keyword.trim()}%`);
            whereSql += ` AND (COALESCE(name_zh, '') ILIKE $${params.length} OR COALESCE(name, '') ILIKE $${params.length})`;
        }
        params.push(safeLimit);
        const rows = await ds.query(
            `SELECT COALESCE(name_zh, name) AS name, COUNT(*)::int AS segments
             FROM roads
             ${whereSql}
             GROUP BY COALESCE(name_zh, name)
             ORDER BY segments DESC, name ASC
             LIMIT $${params.length}`,
            params,
        );
        return rows;
    }
}
