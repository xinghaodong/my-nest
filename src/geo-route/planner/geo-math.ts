export interface LonLat {
    lon: number;
    lat: number;
}

export interface Point2D {
    x: number;
    y: number;
}

export interface LocalProjection {
    originLon: number;
    originLat: number;
    toLocal(p: LonLat): Point2D;
    toLonLat(p: Point2D): LonLat;
}

const EARTH_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * 局部切平面 ENU 近似投影（米制），适用于城市尺度（< 50km）精准距离与 Buffer 计算
 */
export function createLocalProjection(originLon: number, originLat: number): LocalProjection {
    const cosLat = Math.cos(originLat * DEG_TO_RAD);
    return {
        originLon,
        originLat,
        toLocal(p: LonLat): Point2D {
            return {
                x: (p.lon - originLon) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat,
                y: (p.lat - originLat) * DEG_TO_RAD * EARTH_RADIUS_M,
            };
        },
        toLonLat(p: Point2D): LonLat {
            return {
                lon: Number((originLon + (p.x / (EARTH_RADIUS_M * cosLat)) * RAD_TO_DEG).toFixed(7)),
                lat: Number((originLat + (p.y / EARTH_RADIUS_M) * RAD_TO_DEG).toFixed(7)),
            };
        },
    };
}

export function haversineDistanceM(a: LonLat, b: LonLat): number {
    const dLat = (b.lat - a.lat) * DEG_TO_RAD;
    const dLon = (b.lon - a.lon) * DEG_TO_RAD;
    const lat1 = a.lat * DEG_TO_RAD;
    const lat2 = b.lat * DEG_TO_RAD;
    const sinDLat = Math.sin(dLat / 2);
    const sinDLon = Math.sin(dLon / 2);
    const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * 计算从 a 指向 b 的真北顺时针航向角 [0, 360)
 */
export function computeBearingDeg(a: LonLat, b: LonLat): number {
    const lat1 = a.lat * DEG_TO_RAD;
    const lat2 = b.lat * DEG_TO_RAD;
    const dLon = (b.lon - a.lon) * DEG_TO_RAD;
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    const deg = (Math.atan2(y, x) * RAD_TO_DEG + 360) % 360;
    return Number(deg.toFixed(1));
}

export function dist2D(a: Point2D, b: Point2D): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * 点 p 到线段 ab 的最短距离（米）
 */
export function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-12) return dist2D(p, a);
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function orient(a: Point2D, b: Point2D, c: Point2D): number {
    return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: Point2D, b: Point2D, p: Point2D): boolean {
    return (
        Math.min(a.x, b.x) - 1e-9 <= p.x &&
        p.x <= Math.max(a.x, b.x) + 1e-9 &&
        Math.min(a.y, b.y) - 1e-9 <= p.y &&
        p.y <= Math.max(a.y, b.y) + 1e-9
    );
}

export function segmentsIntersect(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
    const o1 = orient(a1, a2, b1);
    const o2 = orient(a1, a2, b2);
    const o3 = orient(b1, b2, a1);
    const o4 = orient(b1, b2, a2);

    if ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) {
        if ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)) return true;
    }
    if (Math.abs(o1) < 1e-9 && onSegment(a1, a2, b1)) return true;
    if (Math.abs(o2) < 1e-9 && onSegment(a1, a2, b2)) return true;
    if (Math.abs(o3) < 1e-9 && onSegment(b1, b2, a1)) return true;
    if (Math.abs(o4) < 1e-9 && onSegment(b1, b2, a2)) return true;
    return false;
}

export function pointInRing(p: Point2D, ring: Point2D[]): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i].x;
        const yi = ring[i].y;
        const xj = ring[j].x;
        const yj = ring[j].y;
        const intersects = yi > p.y !== yj > p.y && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-18) + xi;
        if (intersects) inside = !inside;
    }
    return inside;
}

/**
 * 两条线段 ab 与 cd 之间的最短距离（米；相交则返回 0）
 */
export function segmentToSegmentDist(a: Point2D, b: Point2D, c: Point2D, d: Point2D): number {
    if (segmentsIntersect(a, b, c, d)) return 0;
    return Math.min(
        pointToSegmentDist(a, c, d),
        pointToSegmentDist(b, c, d),
        pointToSegmentDist(c, a, b),
        pointToSegmentDist(d, a, b),
    );
}

/**
 * 线段 ab 到闭合多边形环的最短距离（相交或在内部则返回 0）
 */
export function segmentToRingDist(a: Point2D, b: Point2D, ring: Point2D[]): number {
    if (ring.length < 3) return Infinity;
    if (pointInRing(a, ring) || pointInRing(b, ring)) return 0;

    let minD = Infinity;
    for (let i = 0; i < ring.length; i++) {
        const c = ring[i];
        const d = ring[(i + 1) % ring.length];
        if (segmentsIntersect(a, b, c, d)) return 0;
        minD = Math.min(
            minD,
            pointToSegmentDist(a, c, d),
            pointToSegmentDist(b, c, d),
            pointToSegmentDist(c, a, b),
            pointToSegmentDist(d, a, b),
        );
    }
    return minD;
}

export function pointToRingDist(p: Point2D, ring: Point2D[]): number {
    if (ring.length < 3) return Infinity;
    if (pointInRing(p, ring)) return 0;
    let minD = Infinity;
    for (let i = 0; i < ring.length; i++) {
        minD = Math.min(minD, pointToSegmentDist(p, ring[i], ring[(i + 1) % ring.length]));
    }
    return minD;
}

/**
 * 折线 Douglas-Peucker 抽稀 + 防穿障碰撞回查 + 递归补点
 * 确保简化后的每一条边均满足 isSegmentSafe(a, b) === true
 */
export function simplifyPathSafe(
    points: Point2D[],
    toleranceM: number,
    isSegmentSafe: (a: Point2D, b: Point2D) => boolean,
    enableLosSmoothing = true,
): Point2D[] {
    if (points.length <= 2) return points.slice();

    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;

    const dp = (start: number, end: number) => {
        if (end - start <= 1) return;
        let maxDist = -1;
        let maxIdx = -1;
        const a = points[start];
        const b = points[end];
        for (let i = start + 1; i < end; i++) {
            const d = pointToSegmentDist(points[i], a, b);
            if (d > maxDist) {
                maxDist = d;
                maxIdx = i;
            }
        }
        if (maxDist > toleranceM && maxIdx > start) {
            keep[maxIdx] = 1;
            dp(start, maxIdx);
            dp(maxIdx, end);
        }
    };
    dp(0, points.length - 1);

    // 关键：逐段回查 DP 结果是否切障，切障则递归补回偏离最大的原路径点
    const repair = (start: number, end: number) => {
        if (end - start <= 1) return;
        if (isSegmentSafe(points[start], points[end])) return;

        let bestIdx = -1;
        let bestDist = -1;
        for (let i = start + 1; i < end; i++) {
            const d = pointToSegmentDist(points[i], points[start], points[end]);
            if (d >= bestDist) {
                bestDist = d;
                bestIdx = i;
            }
        }
        if (bestIdx <= start) {
            bestIdx = Math.floor((start + end) / 2);
        }
        keep[bestIdx] = 1;
        repair(start, bestIdx);
        repair(bestIdx, end);
    };

    const indices: number[] = [];
    for (let i = 0; i < points.length; i++) {
        if (keep[i]) indices.push(i);
    }
    for (let k = 0; k < indices.length - 1; k++) {
        repair(indices[k], indices[k + 1]);
    }

    const afterDp: Point2D[] = [];
    for (let i = 0; i < points.length; i++) {
        if (keep[i]) afterDp.push(points[i]);
    }

    if (!enableLosSmoothing) {
        return afterDp;
    }

    // 视线 (LOS) 平滑：贪心跳过安全直连的冗余中间点
    const smoothed: Point2D[] = [afterDp[0]];
    let i = 0;
    while (i < afterDp.length - 1) {
        let furthest = i + 1;
        for (let j = afterDp.length - 1; j > i + 1; j--) {
            if (isSegmentSafe(afterDp[i], afterDp[j])) {
                furthest = j;
                break;
            }
        }
        smoothed.push(afterDp[furthest]);
        i = furthest;
    }

    return smoothed;
}
