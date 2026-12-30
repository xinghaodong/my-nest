export type WaypointActionType = 'rotateYaw' | 'gimbalPitch' | 'hover' | 'takePhoto';

export interface RotateYawAction {
    type: 'rotateYaw';
    headingDeg: number; // WPML 范围 (-180, 180]，0=北，90=东，-90=西，180=南
}

export interface GimbalPitchAction {
    type: 'gimbalPitch';
    pitchDeg: number; // 范围 [-90, 30]，-90=垂直向下，0=水平
}

export interface HoverAction {
    type: 'hover';
    hoverTimeSec: number; // 范围 [1, 600]
}

export interface TakePhotoAction {
    type: 'takePhoto';
    fileSuffix?: string; // 可选命名后缀（司空 2 会拒绝下划线与特殊符号）
}

export type WaypointAction = RotateYawAction | GimbalPitchAction | HoverAction | TakePhotoAction;

export const MAX_ACTIONS_PER_WAYPOINT = 10;

const ACTION_ORDER: Record<WaypointActionType, number> = {
    rotateYaw: 0,
    gimbalPitch: 1,
    hover: 2,
    takePhoto: 3,
};

/**
 * 将任意角度（含 0~360 航向角）归一化到 DJI WPML 要求的 (-180, 180]
 * 正北=0，东=+90，西=-90，南=180
 */
export function normalizeAircraftHeadingDeg(raw: number): number {
    if (!Number.isFinite(raw)) return 0;
    let deg = ((raw + 180) % 360 + 360) % 360 - 180;
    if (deg === -180) deg = 180;
    return Number(deg.toFixed(1));
}

export function clampGimbalPitchDeg(raw: number): number {
    if (!Number.isFinite(raw)) return 0;
    return Number(Math.max(-90, Math.min(30, raw)).toFixed(1));
}

export function clampHoverTimeSec(raw: number): number {
    if (!Number.isFinite(raw)) return 5;
    return Number(Math.max(1, Math.min(600, raw)).toFixed(1));
}

export function sanitizePhotoSuffix(raw?: string): string | undefined {
    if (!raw || typeof raw !== 'string') return undefined;
    const cleaned = raw.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 24);
    return cleaned || undefined;
}

/**
 * 白名单清洗、范围裁剪、同类合并并按真机执行顺序排序：
 * rotateYaw -> gimbalPitch -> hover -> takePhoto
 */
export function sanitizeWaypointActions(raw: unknown): WaypointAction[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];

    let rotateYaw: RotateYawAction | null = null;
    let gimbalPitch: GimbalPitchAction | null = null;
    let hover: HoverAction | null = null;
    const photos: TakePhotoAction[] = [];

    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const type = obj.type;

        if (type === 'rotateYaw') {
            const val = Number(obj.headingDeg);
            if (!Number.isFinite(val)) continue;
            rotateYaw = { type: 'rotateYaw', headingDeg: normalizeAircraftHeadingDeg(val) };
        } else if (type === 'gimbalPitch') {
            const val = Number(obj.pitchDeg);
            if (!Number.isFinite(val)) continue;
            gimbalPitch = { type: 'gimbalPitch', pitchDeg: clampGimbalPitchDeg(val) };
        } else if (type === 'hover') {
            const val = Number(obj.hoverTimeSec);
            if (!Number.isFinite(val)) continue;
            hover = { type: 'hover', hoverTimeSec: clampHoverTimeSec(val) };
        } else if (type === 'takePhoto') {
            const suffix = sanitizePhotoSuffix(typeof obj.fileSuffix === 'string' ? obj.fileSuffix : undefined);
            photos.push(suffix ? { type: 'takePhoto', fileSuffix: suffix } : { type: 'takePhoto' });
        }
    }

    const out: WaypointAction[] = [];
    if (rotateYaw) out.push(rotateYaw);
    if (gimbalPitch) out.push(gimbalPitch);
    if (hover) out.push(hover);
    if (photos.length > 0) {
        // 避免单点误填重复无后缀拍照
        out.push(...photos.slice(0, Math.max(1, MAX_ACTIONS_PER_WAYPOINT - out.length)));
    }

    return out
        .slice(0, MAX_ACTIONS_PER_WAYPOINT)
        .sort((a, b) => ACTION_ORDER[a.type] - ACTION_ORDER[b.type]);
}

/**
 * 合并增量动作到已有动作（同类覆盖，拍照避免重复无后缀）
 */
export function mergeWaypointActions(existing: WaypointAction[], incoming: WaypointAction[]): WaypointAction[] {
    const cleanExisting = sanitizeWaypointActions(existing);
    const cleanIncoming = sanitizeWaypointActions(incoming);
    if (cleanIncoming.length === 0) return cleanExisting;

    const merged: WaypointAction[] = [];
    const incomingTypes = new Set(cleanIncoming.map(a => a.type));

    for (const act of cleanExisting) {
        if (act.type === 'takePhoto' && incomingTypes.has('takePhoto')) {
            continue;
        }
        if (incomingTypes.has(act.type)) {
            continue;
        }
        merged.push(act);
    }
    merged.push(...cleanIncoming);
    return sanitizeWaypointActions(merged);
}

export function formatWaypointActionsSummary(actions: WaypointAction[]): string {
    const clean = sanitizeWaypointActions(actions);
    if (clean.length === 0) return '无动作';
    return clean
        .map(a => {
            if (a.type === 'rotateYaw') return `航向 ${a.headingDeg}°`;
            if (a.type === 'gimbalPitch') return `云台 ${a.pitchDeg}°`;
            if (a.type === 'hover') return `悬停 ${a.hoverTimeSec}s`;
            return a.fileSuffix ? `拍照(${a.fileSuffix})` : '拍照';
        })
        .join(' → ');
}
