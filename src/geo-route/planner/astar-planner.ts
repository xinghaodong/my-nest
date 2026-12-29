import { LonLat, Point2D, createLocalProjection, dist2D, pointToRingDist, pointToSegmentDist, segmentToRingDist, simplifyPathSafe } from './geo-math';

export interface SpatialNoFlyZone {
    id: string;
    name: string;
    level: string; // forbidden / restricted / warning
    minHeightAsl: number;
    maxHeightAsl: number;
    isSimulated: boolean;
    ring: LonLat[];
}

export interface SpatialObstacle {
    id: string;
    name: string;
    type: string;
    groundHeightAsl: number;
    height: number;
    topHeightAsl: number;
    isSimulated: boolean;
    kind: 'point' | 'polygon';
    point?: LonLat;
    ring?: LonLat[];
}

export interface SpatialRoad {
    id: string;
    name: string;
    roadClass: string;
    coords: LonLat[];
}

export interface AStarSegmentInput {
    from: LonLat;
    to: LonLat;
    flightAsl: number;
    safetyMarginM: number;
    verticalSafetyMarginM?: number;
    gridStepM?: number;
    corridorWidthM: number;
    avoidWarningZones?: boolean;
    noFlyZones: SpatialNoFlyZone[];
    obstacles: SpatialObstacle[];
    viaRoads: SpatialRoad[];
}

export interface AStarSegmentResult {
    path: LonLat[];
    gridStepM: number;
    cols: number;
    rows: number;
    expandedNodes: number;
    blockingZoneNames: string[];
}

class MinHeap {
    private keys: Float64Array;
    private vals: Int32Array;
    public size = 0;

    constructor(initialCap = 1024) {
        this.keys = new Float64Array(initialCap);
        this.vals = new Int32Array(initialCap);
    }

    private grow() {
        const nextCap = this.keys.length * 2;
        const nk = new Float64Array(nextCap);
        const nv = new Int32Array(nextCap);
        nk.set(this.keys);
        nv.set(this.vals);
        this.keys = nk;
        this.vals = nv;
    }

    push(key: number, val: number) {
        if (this.size >= this.keys.length) this.grow();
        let i = this.size++;
        this.keys[i] = key;
        this.vals[i] = val;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (this.keys[p] <= this.keys[i]) break;
            this.swap(i, p);
            i = p;
        }
    }

    pop(): number {
        const top = this.vals[0];
        const last = --this.size;
        if (last > 0) {
            this.keys[0] = this.keys[last];
            this.vals[0] = this.vals[last];
            let i = 0;
            while (true) {
                const l = (i << 1) + 1;
                const r = l + 1;
                let smallest = i;
                if (l < last && this.keys[l] < this.keys[smallest]) smallest = l;
                if (r < last && this.keys[r] < this.keys[smallest]) smallest = r;
                if (smallest === i) break;
                this.swap(i, smallest);
                i = smallest;
            }
        }
        return top;
    }

    private swap(a: number, b: number) {
        const tk = this.keys[a];
        const tv = this.vals[a];
        this.keys[a] = this.keys[b];
        this.vals[a] = this.vals[b];
        this.keys[b] = tk;
        this.vals[b] = tv;
    }
}

const DIRS: ReadonlyArray<readonly [number, number, number]> = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
];

const MAX_GRID_CELLS = 90000;
const ROAD_BONUS_DISTANCE_M = 65;
const ROAD_COST_FACTOR = 0.62;
const TURN_PENALTY_FACTOR = 0.18;

/**
 * 确定性 8 邻域膨胀网格 A* 寻路（单段）
 * - 3D 高度过滤：仅阻挡高度区间与当前巡航高度重叠的禁飞区/限高区与障碍物
 * - 贴路折扣：靠近 viaRoads 的栅格代价打折，路径自然沿主干道走
 * - DP 抽稀 + 逐段碰撞回查 + 视线平滑
 */
export function runAStarSegment(input: AStarSegmentInput): AStarSegmentResult {
    const midLon = (input.from.lon + input.to.lon) / 2;
    const midLat = (input.from.lat + input.to.lat) / 2;
    const proj = createLocalProjection(midLon, midLat);

    const startPt = proj.toLocal(input.from);
    const endPt = proj.toLocal(input.to);
    const pad = Math.max(400, input.corridorWidthM);

    const minX = Math.min(startPt.x, endPt.x) - pad;
    const maxX = Math.max(startPt.x, endPt.x) + pad;
    const minY = Math.min(startPt.y, endPt.y) - pad;
    const maxY = Math.max(startPt.y, endPt.y) + pad;
    const spanX = maxX - minX;
    const spanY = maxY - minY;

    // 规则：默认网格步长 <= safetyMargin / 2，防止粗网格+大膨胀封死窄通道；若总网格超上限则温和放大
    const requestedStep = input.gridStepM ?? Math.max(10, Math.min(15, Math.floor(input.safetyMarginM / 2)));
    let step = Math.max(10, Math.min(40, requestedStep));
    const minStepForCap = Math.ceil(Math.sqrt((spanX * spanY) / MAX_GRID_CELLS));
    if (minStepForCap > step) step = minStepForCap;

    const cols = Math.max(8, Math.ceil(spanX / step) + 1);
    const rows = Math.max(8, Math.ceil(spanY / step) + 1);
    const total = cols * rows;

    const toCell = (p: Point2D): [number, number] => [
        Math.min(cols - 1, Math.max(0, Math.round((p.x - minX) / step))),
        Math.min(rows - 1, Math.max(0, Math.round((p.y - minY) / step))),
    ];
    const toPoint = (cx: number, cy: number): Point2D => ({
        x: minX + cx * step,
        y: minY + cy * step,
    });

    // 预留 1.5m 投影/坐标舍入缓冲（A* 使用 midLon/midLat 且输出保留 7 位小数，校验器使用 avgLon/avgLat），避免贴边 29.x m 误判阻断
    const planMargin = input.safetyMarginM + 1.5;

    // 过滤 3D 高度重叠的硬阻挡禁飞/限高区（默认 warning 仅告警不硬挡；avoidWarningZones=true 时一并绕开）
    const activeZones = input.noFlyZones
        .filter(
            z =>
                (z.level === 'forbidden' ||
                    z.level === 'restricted' ||
                    (Boolean(input.avoidWarningZones) && z.level === 'warning')) &&
                z.maxHeightAsl >= input.flightAsl - 5 &&
                z.minHeightAsl <= input.flightAsl + 5 &&
                z.ring.length >= 3,
        )
        .map(z => {
            const localRing = z.ring.map(p => proj.toLocal(p));
            let bx0 = Infinity;
            let by0 = Infinity;
            let bx1 = -Infinity;
            let by1 = -Infinity;
            for (const p of localRing) {
                if (p.x < bx0) bx0 = p.x;
                if (p.y < by0) by0 = p.y;
                if (p.x > bx1) bx1 = p.x;
                if (p.y > by1) by1 = p.y;
            }
            return {
                name: z.name,
                ring: localRing,
                bx0: bx0 - planMargin,
                by0: by0 - planMargin,
                bx1: bx1 + planMargin,
                by1: by1 + planMargin,
            };
        });

    // 过滤高度可能刮蹭的障碍物：与校验器 verticalSafetyMarginM 对齐（默认 15m），额外 0.5m 容差覆盖 aslHeight 两位小数舍入
    const vertMargin = input.verticalSafetyMarginM ?? 15;
    const activeObstacles = input.obstacles
        .filter(o => o.topHeightAsl + vertMargin + 0.5 >= input.flightAsl)
        .map(o => {
            if (o.kind === 'polygon' && o.ring && o.ring.length >= 3) {
                const localRing = o.ring.map(p => proj.toLocal(p));
                let bx0 = Infinity;
                let by0 = Infinity;
                let bx1 = -Infinity;
                let by1 = -Infinity;
                for (const p of localRing) {
                    if (p.x < bx0) bx0 = p.x;
                    if (p.y < by0) by0 = p.y;
                    if (p.x > bx1) bx1 = p.x;
                    if (p.y > by1) by1 = p.y;
                }
                return {
                    name: o.name,
                    kind: 'polygon' as const,
                    ring: localRing,
                    bx0: bx0 - planMargin,
                    by0: by0 - planMargin,
                    bx1: bx1 + planMargin,
                    by1: by1 + planMargin,
                };
            }
            if (o.point) {
                const lp = proj.toLocal(o.point);
                return {
                    name: o.name,
                    kind: 'point' as const,
                    pt: lp,
                    bx0: lp.x - planMargin,
                    by0: lp.y - planMargin,
                    bx1: lp.x + planMargin,
                    by1: lp.y + planMargin,
                };
            }
            return null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

    const localRoads: Point2D[][] = input.viaRoads
        .map(r => r.coords.map(c => proj.toLocal(c)))
        .filter(coords => coords.length >= 2);

    // 预构建阻挡网格（仅扫描要素自身膨胀包围盒，大幅提速！）
    const blocked = new Uint8Array(total);
    const markBox = (
        bx0: number,
        by0: number,
        bx1: number,
        by1: number,
        hitFn: (p: Point2D) => boolean,
    ) => {
        const x0 = Math.max(0, Math.floor((bx0 - minX) / step));
        const x1 = Math.min(cols - 1, Math.ceil((bx1 - minX) / step));
        const y0 = Math.max(0, Math.floor((by0 - minY) / step));
        const y1 = Math.min(rows - 1, Math.ceil((by1 - minY) / step));
        if (x0 > x1 || y0 > y1) return;
        for (let cy = y0; cy <= y1; cy++) {
            const rowOff = cy * cols;
            for (let cx = x0; cx <= x1; cx++) {
                if (blocked[rowOff + cx]) continue;
                if (hitFn(toPoint(cx, cy))) blocked[rowOff + cx] = 1;
            }
        }
    };

    const margin = planMargin;
    for (const z of activeZones) {
        markBox(z.bx0, z.by0, z.bx1, z.by1, p => pointToRingDist(p, z.ring) <= margin);
    }
    for (const o of activeObstacles) {
        if (o.kind === 'polygon' && o.ring) {
            markBox(o.bx0, o.by0, o.bx1, o.by1, p => pointToRingDist(p, o.ring) <= margin);
        } else if (o.kind === 'point' && o.pt) {
            markBox(o.bx0, o.by0, o.bx1, o.by1, p => dist2D(p, o.pt) <= margin);
        }
    }

    // 贴路成本折扣标记（若指定了 viaRoads）
    const roadBonus = new Uint8Array(total);
    if (localRoads.length > 0) {
        for (const line of localRoads) {
            for (let i = 0; i < line.length - 1; i++) {
                const a = line[i];
                const b = line[i + 1];
                const x0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - ROAD_BONUS_DISTANCE_M - minX) / step));
                const x1 = Math.min(cols - 1, Math.ceil((Math.max(a.x, b.x) + ROAD_BONUS_DISTANCE_M - minX) / step));
                const y0 = Math.max(0, Math.floor((Math.min(a.y, b.y) - ROAD_BONUS_DISTANCE_M - minY) / step));
                const y1 = Math.min(rows - 1, Math.ceil((Math.max(a.y, b.y) + ROAD_BONUS_DISTANCE_M - minY) / step));
                for (let cy = y0; cy <= y1; cy++) {
                    const rowOff = cy * cols;
                    for (let cx = x0; cx <= x1; cx++) {
                        if (roadBonus[rowOff + cx]) continue;
                        if (pointToSegmentDist(toPoint(cx, cy), a, b) <= ROAD_BONUS_DISTANCE_M) {
                            roadBonus[rowOff + cx] = 1;
                        }
                    }
                }
            }
        }
    }

    const [sx, sy] = toCell(startPt);
    const [ex, ey] = toCell(endPt);
    const sIdx = sy * cols + sx;
    const eIdx = ey * cols + ex;

    const findBlockingNames = (...pts: Point2D[]): string[] => {
        const nameSet = new Set<string>();
        for (const pt of pts) {
            for (const z of activeZones) {
                if (pointToRingDist(pt, z.ring) <= margin) nameSet.add(z.name);
            }
            for (const o of activeObstacles) {
                if (o.kind === 'polygon' && o.ring && pointToRingDist(pt, o.ring) <= margin) nameSet.add(o.name);
                else if (o.kind === 'point' && o.pt && dist2D(pt, o.pt) <= margin) nameSet.add(o.name);
            }
        }
        return Array.from(nameSet);
    };

    if (blocked[sIdx]) {
        return {
            path: [],
            gridStepM: step,
            cols,
            rows,
            expandedNodes: 0,
            blockingZoneNames: findBlockingNames(startPt, toPoint(sx, sy)),
        };
    }
    if (blocked[eIdx]) {
        return {
            path: [],
            gridStepM: step,
            cols,
            rows,
            expandedNodes: 0,
            blockingZoneNames: findBlockingNames(endPt, toPoint(ex, ey)),
        };
    }

    const gScore = new Float64Array(total);
    gScore.fill(Infinity);
    const parent = new Int32Array(total);
    parent.fill(-1);
    const parentDir = new Int8Array(total);
    parentDir.fill(-1);
    const closed = new Uint8Array(total);

    const hScale = localRoads.length > 0 ? ROAD_COST_FACTOR : 1; // 有贴路折扣时保持启发函数可采纳
    const heuristic = (cx: number, cy: number) => Math.hypot(ex - cx, ey - cy) * hScale;

    const heap = new MinHeap(2048);
    gScore[sIdx] = 0;
    heap.push(heuristic(sx, sy), sIdx);

    let found = false;
    let expandedNodes = 0;

    while (heap.size > 0) {
        const cur = heap.pop();
        if (closed[cur]) continue;
        closed[cur] = 1;
        expandedNodes++;

        if (cur === eIdx) {
            found = true;
            break;
        }

        const cx = cur % cols;
        const cy = (cur - cx) / cols;
        const prevDir = parentDir[cur];

        for (let d = 0; d < DIRS.length; d++) {
            const [dx, dy, baseCost] = DIRS[d];
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
            const nIdx = ny * cols + nx;
            if (closed[nIdx] || blocked[nIdx]) continue;

            // 防对角擦角切入安全余量（任一正交邻格阻挡则禁止斜向穿越）
            if (dx !== 0 && dy !== 0) {
                if (blocked[cy * cols + nx] || blocked[ny * cols + cx]) continue;
            }

            let stepCost = baseCost;
            if (roadBonus[nIdx]) stepCost *= ROAD_COST_FACTOR;
            if (prevDir !== -1 && prevDir !== d) stepCost += TURN_PENALTY_FACTOR;

            const tentativeG = gScore[cur] + stepCost;
            if (tentativeG < gScore[nIdx]) {
                gScore[nIdx] = tentativeG;
                parent[nIdx] = cur;
                parentDir[nIdx] = d;
                heap.push(tentativeG + heuristic(nx, ny), nIdx);
            }
        }
    }

    if (!found) {
        return {
            path: [],
            gridStepM: step,
            cols,
            rows,
            expandedNodes,
            blockingZoneNames: activeZones.map(z => z.name).slice(0, 5),
        };
    }

    // 回溯网格路径并用精确起终点坐标替换首尾
    const rawPts: Point2D[] = [];
    let cur = eIdx;
    while (cur !== -1) {
        const cx = cur % cols;
        const cy = (cur - cx) / cols;
        rawPts.push(toPoint(cx, cy));
        cur = parent[cur];
    }
    rawPts.reverse();
    rawPts[0] = startPt;
    rawPts[rawPts.length - 1] = endPt;

    // 严格几何碰撞检测：用于 DP 回查补点与 LOS 平滑
    const isSegmentSafe = (a: Point2D, b: Point2D): boolean => {
        for (const z of activeZones) {
            if (segmentToRingDist(a, b, z.ring) < margin) return false;
        }
        for (const o of activeObstacles) {
            if (o.kind === 'polygon' && o.ring) {
                if (segmentToRingDist(a, b, o.ring) < margin) return false;
            } else if (o.kind === 'point' && o.pt) {
                if (pointToSegmentDist(o.pt, a, b) < margin) return false;
            }
        }
        return true;
    };

    // 指定了途经道路时禁用激进 LOS 拉直，保留贴路几何特征；仅做 DP + 防穿障回查
    const simplified = simplifyPathSafe(rawPts, Math.max(8, step * 0.8), isSegmentSafe, localRoads.length === 0);
    const outPath = simplified.map(p => proj.toLonLat(p));
    outPath[0] = { lon: Number(input.from.lon.toFixed(7)), lat: Number(input.from.lat.toFixed(7)) };
    outPath[outPath.length - 1] = { lon: Number(input.to.lon.toFixed(7)), lat: Number(input.to.lat.toFixed(7)) };

    return {
        path: outPath,
        gridStepM: step,
        cols,
        rows,
        expandedNodes,
        blockingZoneNames: [],
    };
}
