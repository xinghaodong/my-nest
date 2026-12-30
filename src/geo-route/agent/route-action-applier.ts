import { haversineDistanceM } from '../planner/geo-math';
import {
    WaypointAction,
    WaypointActionType,
    formatWaypointActionsSummary,
    mergeWaypointActions,
    sanitizeWaypointActions,
} from '../planner/waypoint-actions';
import { cleanPlaceToken, isPlaceholderPlaceName, normalizePlaceKey } from './place-matcher';

export interface ActionOpIntent {
    scope: 'target' | 'all_targets' | 'end' | 'all' | 'clear';
    targetName?: string | null;
    clearMode?: 'all' | WaypointActionType;
    actions: WaypointAction[];
}

const ALLOWED_ACTION_SCOPES = new Set(['target', 'all_targets', 'end', 'all', 'clear']);
const ALLOWED_CLEAR_MODES = new Set(['all', 'takePhoto', 'hover', 'gimbalPitch', 'rotateYaw']);

export function sanitizeActionOps(raw: unknown): ActionOpIntent[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: ActionOpIntent[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const scope =
            typeof obj.scope === 'string' && ALLOWED_ACTION_SCOPES.has(obj.scope)
                ? (obj.scope as ActionOpIntent['scope'])
                : null;
        if (!scope) continue;

        let targetName: string | null = null;
        if (typeof obj.targetName === 'string' && obj.targetName.trim()) {
            const cleaned = cleanPlaceToken(obj.targetName);
            targetName = cleaned && !isPlaceholderPlaceName(cleaned) ? cleaned : null;
        }
        if (scope === 'target' && !targetName) continue;

        if (scope === 'clear') {
            const clearMode =
                typeof obj.clearMode === 'string' && ALLOWED_CLEAR_MODES.has(obj.clearMode)
                    ? (obj.clearMode as ActionOpIntent['clearMode'])
                    : 'all';
            out.push({ scope: 'clear', targetName, clearMode, actions: [] });
        } else {
            const actions = sanitizeWaypointActions(obj.actions);
            if (actions.length === 0) continue;
            out.push({ scope, targetName, actions });
        }
        if (out.length >= 8) break;
    }
    return out;
}

export function findNamedPlaceIndexInWaypoints(
    name: string,
    candidates: Array<{ name: string; lon: number; lat: number }>,
    waypoints: Array<{ lon: number; lat: number }>,
): number {
    const clean = name.trim();
    if (!clean || waypoints.length === 0) return -1;
    const normTarget = normalizePlaceKey(clean);
    const matchPlace =
        candidates.find(c => c.name.trim() === clean) ||
        candidates.find(c => normalizePlaceKey(c.name) === normTarget) ||
        candidates.find(c => {
            const nc = normalizePlaceKey(c.name);
            return nc && normTarget && (nc.includes(normTarget) || normTarget.includes(nc));
        });
    if (!matchPlace) return -1;

    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < waypoints.length; i++) {
        const d = haversineDistanceM(waypoints[i], matchPlace);
        if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
        }
    }
    return bestDist <= 30 ? bestIdx : -1;
}

export function inheritActionsFromPrevious(
    newWaypoints: any[],
    prevWaypoints?: Array<{ lon: number; lat: number; actions?: any[] }>,
): void {
    if (!Array.isArray(prevWaypoints) || prevWaypoints.length === 0) return;
    for (const prev of prevWaypoints) {
        const cleanActions = sanitizeWaypointActions(prev.actions);
        if (cleanActions.length === 0) continue;
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < newWaypoints.length; i++) {
            const d = haversineDistanceM(newWaypoints[i], prev);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
            }
        }
        if (bestIdx >= 0 && bestDist <= 20) {
            newWaypoints[bestIdx].actions = mergeWaypointActions(
                newWaypoints[bestIdx].actions || [],
                cleanActions,
            );
        }
    }
}

export function applyActionOpsToWaypoints(params: {
    waypoints: any[];
    actionOps: ActionOpIntent[];
    isClosedLoop: boolean;
    dock: { name: string; lon: number; lat: number } | null;
    targets: Array<{ name: string; lon: number; lat: number }>;
    to: { name: string; lon: number; lat: number } | null;
}): { summaries: string[]; warnings: string[] } {
    const { waypoints, actionOps, isClosedLoop, dock, targets, to } = params;
    const summaries: string[] = [];
    const warnings: string[] = [];
    if (!actionOps.length || waypoints.length === 0) return { summaries, warnings };

    const namedPool: Array<{ name: string; lon: number; lat: number }> = [];
    if (dock) namedPool.push(dock);
    for (const t of targets) namedPool.push(t);
    if (to) namedPool.push(to);

    const lastDisplayIdx = isClosedLoop && waypoints.length >= 3 ? waypoints.length - 2 : waypoints.length - 1;

    const findTargetWaypointIndices = (): number[] => {
        const idxs: number[] = [];
        for (const t of targets) {
            const idx = findNamedPlaceIndexInWaypoints(t.name, [t], waypoints);
            if (idx >= 0 && idx > 0 && !idxs.includes(idx)) idxs.push(idx);
        }
        return idxs;
    };

    const clearLabelMap: Record<string, string> = {
        takePhoto: '拍照',
        hover: '悬停',
        gimbalPitch: '云台俯仰',
        rotateYaw: '航向角',
        all: '全部动作',
    };

    for (const op of actionOps) {
        if (op.scope === 'clear') {
            const mode = op.clearMode || 'all';
            const clearFn = (wp: any) => {
                const prev = sanitizeWaypointActions(wp.actions);
                wp.actions = mode === 'all' ? [] : prev.filter(a => a.type !== mode);
            };
            if (op.targetName) {
                const idx = findNamedPlaceIndexInWaypoints(op.targetName, namedPool, waypoints);
                if (idx >= 0) {
                    clearFn(waypoints[idx]);
                    summaries.push(
                        `已清空航点 #${waypoints[idx].seq ?? idx + 1}（${op.targetName}）的${clearLabelMap[mode] || '全部动作'}`,
                    );
                } else {
                    warnings.push(`当前航线未找到「${op.targetName}」，未清空动作`);
                }
            } else {
                for (const wp of waypoints) clearFn(wp);
                summaries.push(`已清空所有航点的${clearLabelMap[mode] || '全部动作'}`);
            }
            continue;
        }

        const opActions = sanitizeWaypointActions(op.actions);
        if (opActions.length === 0) continue;
        const actText = formatWaypointActionsSummary(opActions);

        if (op.scope === 'target' && op.targetName) {
            const idx = findNamedPlaceIndexInWaypoints(op.targetName, namedPool, waypoints);
            if (idx >= 0) {
                waypoints[idx].actions = mergeWaypointActions(waypoints[idx].actions || [], opActions);
                summaries.push(`航点 #${waypoints[idx].seq ?? idx + 1}（${op.targetName}）：${actText}`);
            } else {
                warnings.push(`当前航线未匹配到「${op.targetName}」，未挂载动作`);
            }
            continue;
        }

        if (op.scope === 'end') {
            const idx = Math.max(0, lastDisplayIdx);
            waypoints[idx].actions = mergeWaypointActions(waypoints[idx].actions || [], opActions);
            const endLabel = to?.name || (isClosedLoop ? '末个巡检点' : '终点');
            summaries.push(`航点 #${waypoints[idx].seq ?? idx + 1}（${endLabel}）：${actText}`);
            continue;
        }

        if (op.scope === 'all') {
            const startIdx = waypoints.length >= 2 ? 1 : 0;
            const count = Math.max(0, lastDisplayIdx - startIdx + 1);
            for (let i = startIdx; i <= lastDisplayIdx; i++) {
                waypoints[i].actions = mergeWaypointActions(waypoints[i].actions || [], opActions);
            }
            summaries.push(`已为 ${count} 个航点（不含起飞点）设置：${actText}`);
            continue;
        }

        // scope === 'all_targets'
        const targetIdxs = findTargetWaypointIndices();
        if (targetIdxs.length > 0) {
            for (const idx of targetIdxs) {
                waypoints[idx].actions = mergeWaypointActions(waypoints[idx].actions || [], opActions);
            }
            summaries.push(`已为 ${targetIdxs.length} 个巡检点设置：${actText}`);
        } else {
            const idx = Math.max(0, lastDisplayIdx);
            waypoints[idx].actions = mergeWaypointActions(waypoints[idx].actions || [], opActions);
            const endLabel = to?.name || '终点';
            summaries.push(
                `当前为点对点直飞，已为终点 #${waypoints[idx].seq ?? idx + 1}（${endLabel}）设置：${actText}`,
            );
        }
    }

    return { summaries, warnings };
}
