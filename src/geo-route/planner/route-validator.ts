import { DroneProfile } from './drone-profiles';
import { createLocalProjection, haversineDistanceM, pointToRingDist, pointToSegmentDist, segmentToRingDist, dist2D } from './geo-math';
import { SpatialNoFlyZone, SpatialObstacle } from './astar-planner';
import { WaypointAction } from './waypoint-actions';

export interface RouteWaypoint {
    seq: number;
    lon: number;
    lat: number;
    altitude: number;
    aslHeight: number;
    heightMode: 'RELATIVE' | 'ASL';
    speed: number;
    heading: number;
    groundAsl: number;
    actions: WaypointAction[];
}

export interface ValidationIssue {
    code: string;
    severity: 'error' | 'warning';
    segmentIndex?: number; // 0 表示 waypoints[0] -> waypoints[1]
    waypointSeq?: number;
    message: string;
}

export interface ValidationReport {
    passed: boolean;
    errors: ValidationIssue[];
    warnings: ValidationIssue[];
    badSegmentIndices: number[];
    warnSegmentIndices: number[];
    totalDistanceM: number;
    estimatedTimeSec: number;
    estimatedBatteryPct: number;
    remainingBatteryPct: number;
    waypointCount: number;
    droneModel: string;
    heightDatum: 'ASL';
    isSimulated: boolean;
    dataVersion: string;
    coverageNote: string;
}

export interface ValidateRouteInput {
    waypoints: RouteWaypoint[];
    noFlyZones: SpatialNoFlyZone[];
    obstacles: SpatialObstacle[];
    safetyMarginM: number;
    profile: DroneProfile;
    dataVersion: string;
    isSimulated: boolean;
    coverageNote: string;
}

/**
 * 全维度合规校验（生成后、航点拖动微调后、导出 KMZ 前均强制执行）
 */
export function validateRoute(input: ValidateRouteInput): ValidationReport {
    const { waypoints, noFlyZones, obstacles, safetyMarginM, profile } = input;
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const badSegSet = new Set<number>();
    const warnSegSet = new Set<number>();

    if (!Array.isArray(waypoints) || waypoints.length < 2) {
        errors.push({
            code: 'INSUFFICIENT_WAYPOINTS',
            severity: 'error',
            message: '航线至少需要包含 2 个航点（起点和终点）',
        });
        return {
            passed: false,
            errors,
            warnings,
            badSegmentIndices: [],
            warnSegmentIndices: [],
            totalDistanceM: 0,
            estimatedTimeSec: 0,
            estimatedBatteryPct: 0,
            remainingBatteryPct: 100,
            waypointCount: waypoints?.length ?? 0,
            droneModel: profile.name,
            heightDatum: 'ASL',
            isSimulated: input.isSimulated,
            dataVersion: input.dataVersion,
            coverageNote: input.coverageNote,
        };
    }

    if (waypoints.length > profile.maxWaypoints) {
        errors.push({
            code: 'TOO_MANY_WAYPOINTS',
            severity: 'error',
            message: `航点数量 ${waypoints.length} 超过 ${profile.name} 保守上限 ${profile.maxWaypoints}`,
        });
    }

    const avgLon = waypoints.reduce((s, w) => s + w.lon, 0) / waypoints.length;
    const avgLat = waypoints.reduce((s, w) => s + w.lat, 0) / waypoints.length;
    const proj = createLocalProjection(avgLon, avgLat);
    const localWps = waypoints.map(w => proj.toLocal({ lon: w.lon, lat: w.lat }));

    // 1. 起降垂直爬升通道净空校验
    const checkVerticalChannel = (idx: number, label: string) => {
        const wp = waypoints[idx];
        const pt = localWps[idx];
        const minZ = wp.groundAsl;
        const maxZ = wp.aslHeight;
        for (const z of noFlyZones) {
            if (z.level === 'warning') continue;
            if (z.maxHeightAsl < minZ || z.minHeightAsl > maxZ) continue;
            const ring = z.ring.map(p => proj.toLocal(p));
            const d = pointToRingDist(pt, ring);
            if (d === 0) {
                errors.push({
                    code: idx === 0 ? 'TAKEOFF_IN_NFZ' : 'LANDING_IN_NFZ',
                    severity: 'error',
                    waypointSeq: wp.seq,
                    message: `${label}位于${z.level === 'forbidden' ? '禁飞区' : '限高区'}「${z.name}」内`,
                });
            } else if (d < safetyMarginM) {
                errors.push({
                    code: idx === 0 ? 'TAKEOFF_TOO_CLOSE_NFZ' : 'LANDING_TOO_CLOSE_NFZ',
                    severity: 'error',
                    waypointSeq: wp.seq,
                    message: `${label}距「${z.name}」仅 ${d.toFixed(1)}m，低于安全余量 ${safetyMarginM}m`,
                });
            }
        }
    };
    checkVerticalChannel(0, '起点');
    checkVerticalChannel(waypoints.length - 1, '终点');

    // 2. 逐航段 3D 碰撞、障碍物净距、航段长度与爬升/下降坡度校验
    let totalDistanceM = 0;
    let totalTimeSec = 0;
    // 起飞爬升与降落估算
    totalTimeSec += Math.max(0, waypoints[0].aslHeight - waypoints[0].groundAsl) / profile.maxAscentSpeedMps;
    totalTimeSec +=
        Math.max(0, waypoints[waypoints.length - 1].aslHeight - waypoints[waypoints.length - 1].groundAsl) /
        profile.maxDescentSpeedMps;

    const localZones = noFlyZones.map(z => ({ ...z, localRing: z.ring.map(p => proj.toLocal(p)) }));
    const localObstacles = obstacles.map(o => ({
        ...o,
        localRing: o.kind === 'polygon' && o.ring ? o.ring.map(p => proj.toLocal(p)) : undefined,
        localPt: o.kind === 'point' && o.point ? proj.toLocal(o.point) : undefined,
    }));

    for (let i = 0; i < waypoints.length - 1; i++) {
        const wa = waypoints[i];
        const wb = waypoints[i + 1];
        const pa = localWps[i];
        const pb = localWps[i + 1];

        const segDist = haversineDistanceM(wa, wb);
        totalDistanceM += segDist;

        const segSpeed = Math.max(1, Math.min(profile.maxHorizontalSpeedMps, wb.speed || profile.defaultCruiseSpeedMps));
        const dAlt = wb.aslHeight - wa.aslHeight;
        const horizTime = segDist / segSpeed;
        const vertTime =
            dAlt >= 0 ? dAlt / profile.maxAscentSpeedMps : Math.abs(dAlt) / profile.maxDescentSpeedMps;
        totalTimeSec += Math.max(horizTime, vertTime) + 1.5; // 转弯缓冲 1.5s

        if (segDist < 3) {
            warnings.push({
                code: 'SHORT_SEGMENT',
                severity: 'warning',
                segmentIndex: i,
                message: `航段 ${wa.seq}→${wb.seq} 过短（${segDist.toFixed(1)}m）`,
            });
        }

        if (horizTime > 0.1 && vertTime > horizTime * 1.15) {
            warnings.push({
                code: 'STEEP_SLOPE',
                severity: 'warning',
                segmentIndex: i,
                message: `航段 ${wa.seq}→${wb.seq} 高度变化 ${dAlt.toFixed(1)}m 较陡，飞行时将自动减速爬升/下降`,
            });
        }

        const segMinZ = Math.min(wa.aslHeight, wb.aslHeight);
        const segMaxZ = Math.max(wa.aslHeight, wb.aslHeight);

        // 2a. 3D 禁飞/限高/警示区校验
        for (const z of localZones) {
            if (z.maxHeightAsl < segMinZ || z.minHeightAsl > segMaxZ) continue;
            const d = segmentToRingDist(pa, pb, z.localRing);
            if (z.level === 'warning') {
                if (d < safetyMarginM) {
                    warnSegSet.add(i);
                    warnings.push({
                        code: 'CROSS_WARNING_ZONE',
                        severity: 'warning',
                        segmentIndex: i,
                        message: `航段 ${wa.seq}→${wb.seq} 靠近/穿过警示区「${z.name}」`,
                    });
                }
                continue;
            }
            if (d === 0) {
                badSegSet.add(i);
                errors.push({
                    code: 'CROSS_NFZ',
                    severity: 'error',
                    segmentIndex: i,
                    message: `航段 ${wa.seq}→${wb.seq} 穿过${z.level === 'forbidden' ? '禁飞区' : '限高区'}「${z.name}」`,
                });
            } else if (d < safetyMarginM) {
                badSegSet.add(i);
                errors.push({
                    code: 'NFZ_MARGIN_VIOLATION',
                    severity: 'error',
                    segmentIndex: i,
                    message: `航段 ${wa.seq}→${wb.seq} 距「${z.name}」仅 ${d.toFixed(1)}m（要求 ≥ ${safetyMarginM}m）`,
                });
            }
        }

        // 2b. 障碍物水平/垂直净距校验
        for (const o of localObstacles) {
            const clearanceRequired = o.topHeightAsl + profile.verticalSafetyMarginM;
            if (segMinZ >= clearanceRequired) continue; // 航段整体高于障碍物顶 + 垂直安全净距

            const d =
                o.kind === 'polygon' && o.localRing
                    ? segmentToRingDist(pa, pb, o.localRing)
                    : o.localPt
                      ? pointToSegmentDist(o.localPt, pa, pb)
                      : Infinity;

            if (d === 0) {
                badSegSet.add(i);
                errors.push({
                    code: 'COLLIDE_OBSTACLE',
                    severity: 'error',
                    segmentIndex: i,
                    message: `航段 ${wa.seq}→${wb.seq} 穿过障碍物「${o.name}」（顶高 ${o.topHeightAsl.toFixed(1)}m ASL）`,
                });
            } else if (d < safetyMarginM) {
                badSegSet.add(i);
                errors.push({
                    code: 'OBSTACLE_MARGIN_VIOLATION',
                    severity: 'error',
                    segmentIndex: i,
                    message: `航段 ${wa.seq}→${wb.seq} 距障碍物「${o.name}」仅 ${d.toFixed(1)}m（要求 ≥ ${safetyMarginM}m）`,
                });
            }
        }
    }

    // 3. 续航/里程/电量估算（基于 Matrice 4TD 保守标定）
    const usedBatteryPct = Number(
        Math.min(100, (totalTimeSec / profile.nominalMaxFlightTimeSec) * 100 * 1.15).toFixed(1),
    );
    const remainingBatteryPct = Number(Math.max(0, 100 - usedBatteryPct).toFixed(1));

    if (totalDistanceM > profile.maxDistanceM * 0.75) {
        errors.push({
            code: 'DISTANCE_EXCEEDED',
            severity: 'error',
            message: `总里程 ${(totalDistanceM / 1000).toFixed(2)}km 超出 ${profile.name} 保守航程上限`,
        });
    }

    // 4. 重复错误去重，保持提示清爽
    const seen = new Set<string>();
    const dedupErrors = errors.filter(e => {
        const k = `${e.code}|${e.segmentIndex ?? ''}|${e.waypointSeq ?? ''}|${e.message}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });

    if (input.isSimulated) {
        warnings.unshift({
            code: 'SIMULATED_DATA',
            severity: 'warning',
            message: '本次校验包含模拟禁飞区/障碍物数据，仅供离线规划与预览演示，不可直接用于真机起飞',
        });
    }

    return {
        passed: dedupErrors.length === 0,
        errors: dedupErrors,
        warnings,
        badSegmentIndices: Array.from(badSegSet).sort((a, b) => a - b),
        warnSegmentIndices: Array.from(warnSegSet)
            .filter(i => !badSegSet.has(i))
            .sort((a, b) => a - b),
        totalDistanceM: Number(totalDistanceM.toFixed(1)),
        estimatedTimeSec: Math.round(totalTimeSec),
        estimatedBatteryPct: usedBatteryPct,
        remainingBatteryPct,
        waypointCount: waypoints.length,
        droneModel: profile.name,
        heightDatum: 'ASL',
        isSimulated: input.isSimulated,
        dataVersion: input.dataVersion,
        coverageNote: input.coverageNote,
    };
}

// 供外部按需复用点距离
export { dist2D };
