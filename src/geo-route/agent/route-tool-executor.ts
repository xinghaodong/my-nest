import { ServiceUnavailableException } from '@nestjs/common';
import { LlmToolCall } from '../../common/llm/use-agent-llm';
import { ConfirmPlaceSelectionDto, RouteChatContextDto } from '../dto/route-chat.dto';
import { haversineDistanceM } from '../planner/geo-math';
import { formatWaypointActionsSummary, sanitizeWaypointActions } from '../planner/waypoint-actions';
import { RoutePlannerService } from '../route-planner.service';
import {
    dedupeNearbySameNamePlaces,
    dedupeStrings,
    extractAddressFromAliases,
    formatDistance,
    formatDuration,
    fuzzyMatchPlaces,
    isPlaceholderPlaceName,
    normalizePlaceKey,
} from './place-matcher';
import { ActionOpIntent, applyActionOpsToWaypoints, inheritActionsFromPrevious } from './route-action-applier';

export type ChatStatus = 'need_info' | 'need_disambiguation' | 'planned' | 'chat' | 'error';
export type IntentSource = 'llm' | 'rule-fallback';

export interface PlaceCandidate {
    id: string;
    name: string;
    type: string;
    lon: number;
    lat: number;
    source?: string;
    address?: string;
}

export interface UnmatchedPlaceEntry {
    role: 'dock' | 'target' | 'to';
    query: string;
}

export interface ChatQuestion {
    field: 'dock' | 'target' | 'cruiseHeight' | 'speed' | 'place_not_found' | 'reset';
    label: string;
    prompt: string;
    suggestions: string[];
}

export interface ChatAmbiguity {
    role: 'dock' | 'target' | 'to';
    query: string;
    candidates: PlaceCandidate[];
}

export interface ResolvedPlaces {
    dock: PlaceCandidate | null;
    targets: PlaceCandidate[];
    to: PlaceCandidate | null;
    viaRoads: string[];
}

export interface ParsedRouteIntentSummary {
    dockName: string | null;
    targetNames: string[];
    toName: string | null;
    viaRoadNames: string[];
    returnToHome: boolean | null;
    avoidWarningZones: boolean | null;
    cruiseHeight: number | null;
    heightMode: 'RELATIVE' | 'ASL' | null;
    speed: number | null;
    safetyMargin: number | null;
    actionOps: ActionOpIntent[];
    actionHint: 'plan' | 'clarify' | 'reset' | 'chat' | 'query';
    chatReply: string | null;
    missingFields: string[];
}

export interface RouteChatResponse {
    status: ChatStatus;
    reply: string;
    intentSource: IntentSource;
    parsedIntent: ParsedRouteIntentSummary;
    questions: ChatQuestion[];
    ambiguities: ChatAmbiguity[];
    resolvedPlaces: ResolvedPlaces;
    warnings: string[];
    routeResult?: any;
    errorCode?: string;
    action?: 'reset';
    strippedForbiddenFields?: string[];
    unmatchedPlaces?: UnmatchedPlaceEntry[];
    pendingToolCalls?: LlmToolCall[];
}

function emptySummary(): ParsedRouteIntentSummary {
    return {
        dockName: null,
        targetNames: [],
        toName: null,
        viaRoadNames: [],
        returnToHome: null,
        avoidWarningZones: null,
        cruiseHeight: null,
        heightMode: null,
        speed: null,
        safetyMargin: null,
        actionOps: [],
        actionHint: 'plan',
        chatReply: null,
        missingFields: [],
    };
}

function coordKey(pt?: { lon: number; lat: number } | null): string {
    if (!pt) return 'none';
    return `${Number(pt.lon).toFixed(5)},${Number(pt.lat).toFixed(5)}`;
}

function waypointActionsSig(wps?: Array<{ actions?: any[] }>): string {
    if (!Array.isArray(wps) || !wps.length) return '';
    return wps
        .map(w => JSON.stringify(sanitizeWaypointActions(w.actions)))
        .join('|');
}

function buildStateSignature(params: {
    dock?: { lon: number; lat: number } | null;
    targets: Array<{ lon: number; lat: number }>;
    to?: { lon: number; lat: number } | null;
    viaRoads: string[];
    returnToHome: boolean;
    avoidWarningZones: boolean;
    cruiseHeight: number | null;
    heightMode: 'RELATIVE' | 'ASL';
    speed: number | null;
    safetyMargin: number;
    actionsSig: string;
}): string {
    return JSON.stringify({
        d: coordKey(params.dock),
        t: params.targets.map(coordKey),
        e: params.returnToHome ? 'loop' : coordKey(params.to),
        r: params.viaRoads,
        l: params.returnToHome,
        a: params.avoidWarningZones,
        h: params.cruiseHeight,
        hm: params.heightMode,
        s: params.speed,
        sm: params.safetyMargin,
        act: params.actionsSig,
    });
}

export function buildRouteQueryReply(context?: RouteChatContextDto): string {
    const ctxWps = Array.isArray(context?.currentWaypoints) ? context!.currentWaypoints! : [];
    if (ctxWps.length < 2) {
        return '当前地图上还没有加载或生成航线哦～你可以直接说“从迎泽公园到太原站 120m”，或者点左上角「已保存」加载一条历史航线。';
    }

    const isLoop = Boolean(
        context?.returnToHome ??
            (ctxWps.length >= 3 && haversineDistanceM(ctxWps[0], ctxWps[ctxWps.length - 1]) < 5),
    );
    const dockLabel =
        context?.dock?.name && !isPlaceholderPlaceName(context.dock.name) ? context.dock.name.trim() : '起飞点';
    const viaLabels = (context?.viaPoints || []).map((p, idx) =>
        p.name && !isPlaceholderPlaceName(p.name) ? p.name.trim() : `巡检点${idx + 1}`,
    );
    const toLabel =
        context?.to?.name && !isPlaceholderPlaceName(context.to.name) ? context.to.name.trim() : '终点';
    const pathParts = isLoop ? [dockLabel, ...viaLabels, '返航'] : [dockLabel, ...viaLabels, toLabel];

    const title = context?.savedRouteName?.trim()
        ? `已保存航线「${context.savedRouteName.trim()}」`
        : '当前航线';
    const lines: string[] = [
        `能看到～地图上是${title}（${isLoop ? '闭环返航' : '点对点'}）：${pathParts.join(' → ')}。`,
    ];

    const configuredDetails: string[] = [];
    let configuredCount = 0;
    for (let i = 0; i < ctxWps.length; i++) {
        const acts = sanitizeWaypointActions(ctxWps[i].actions);
        if (acts.length > 0) {
            configuredCount++;
            if (configuredDetails.length < 3) {
                const wpNo = ctxWps[i].seq ?? i + 1;
                configuredDetails.push(`#${wpNo}（${formatWaypointActionsSummary(acts)}）`);
            }
        }
    }
    const actionText =
        configuredCount > 0
            ? `，其中 ${configuredCount} 个已配置动作（${configuredDetails.join('、')}${configuredCount > 3 ? ' 等' : ''}）`
            : '，暂未配置航点动作';
    lines.push(`航点信息：共 ${ctxWps.length} 个航点${actionText}。`);

    const paramParts: string[] = [];
    if (context?.cruiseHeight !== undefined && context?.cruiseHeight !== null) {
        paramParts.push(
            `${context.heightMode === 'ASL' ? '正高' : '相对起飞'} ${Math.round(context.cruiseHeight)}m${context.heightMode === 'ASL' ? ' ASL' : ''}`,
        );
    }
    if (context?.speed !== undefined && context?.speed !== null) {
        paramParts.push(`速度 ${context.speed}m/s`);
    }
    if (context?.safetyMargin !== undefined && context?.safetyMargin !== null) {
        paramParts.push(`安全余量 ${Math.round(context.safetyMargin)}m`);
    }
    if (context?.viaRoads?.length) {
        paramParts.push(`沿 ${context.viaRoads.join('、')}`);
    }
    if (paramParts.length > 0) {
        lines.push(`飞行参数：${paramParts.join(' · ')}。`);
    }

    const summary = context?.validationSummary;
    if (summary) {
        const distText = summary.totalDistanceM !== undefined ? `里程 ${formatDistance(summary.totalDistanceM)}` : '';
        const timeText =
            summary.estimatedTimeSec !== undefined ? `预计耗时 ${formatDuration(summary.estimatedTimeSec)}` : '';
        const passText = summary.passed !== undefined ? `校验${summary.passed ? '已通过' : '存在阻断项'}` : '';
        const simText = summary.isSimulated ? '（含模拟数据）' : '';
        const metrics = [distText, timeText, passText ? `${passText}${simText}` : ''].filter(Boolean);
        if (metrics.length > 0) {
            lines.push(`规划指标：${metrics.join('，')}。`);
        }
    }

    return lines.join('\n');
}

export class RouteToolExecutor {
    constructor(private readonly routePlannerService: RoutePlannerService) {}

    private async resolveSinglePlace(
        role: 'dock' | 'target' | 'to',
        query: string,
        confirmSelections: ConfirmPlaceSelectionDto[],
    ): Promise<
        | { status: 'resolved'; place: PlaceCandidate }
        | { status: 'ambiguous'; ambiguity: ChatAmbiguity }
        | { status: 'not_found'; query: string }
    > {
        const cleanQuery = query.trim();

        const toCandidate = (r: any): PlaceCandidate => {
            const candidate: PlaceCandidate = {
                id: String(r.id),
                name: String(r.name),
                type: String(r.type || 'poi'),
                lon: Number(r.lon),
                lat: Number(r.lat),
            };
            if (r.source) candidate.source = String(r.source);
            const address = extractAddressFromAliases(r.aliases);
            if (address) candidate.address = address;
            return candidate;
        };

        const confirmed = confirmSelections.find(
            s => s.role === role && (s.query === cleanQuery || s.query.trim() === cleanQuery),
        );

        let rows = await this.routePlannerService.searchPlaces(cleanQuery, undefined, 20);
        if (rows.length === 0) {
            const stripped = cleanQuery.replace(/(?:机巢|机场|起飞点)$/, '').trim();
            if (stripped && stripped.length >= 2 && stripped !== cleanQuery) {
                rows = await this.routePlannerService.searchPlaces(stripped, undefined, 20);
            }
        }

        let cachedAllRows: any[] | null = null;
        if (confirmed) {
            let hit = rows.find((r: any) => String(r.id) === String(confirmed.placeId));
            if (!hit) {
                cachedAllRows = await this.routePlannerService.searchPlaces(undefined, undefined, 200);
                hit = cachedAllRows.find((r: any) => String(r.id) === String(confirmed.placeId));
            }
            if (hit) {
                return { status: 'resolved', place: toCandidate(hit) };
            }
        }

        let fromFuzzyFallback = false;
        if (rows.length === 0) {
            const allRows = cachedAllRows ?? (await this.routePlannerService.searchPlaces(undefined, undefined, 200));
            rows = fuzzyMatchPlaces(cleanQuery, allRows);
            fromFuzzyFallback = rows.length > 0;
        }

        if (rows.length === 0) {
            return { status: 'not_found', query: cleanQuery };
        }

        rows = dedupeNearbySameNamePlaces(rows, 800);

        if (!fromFuzzyFallback) {
            const exactHits = rows.filter((r: any) => {
                if (String(r.name).trim() === cleanQuery) return true;
                if (Array.isArray(r.aliases)) {
                    return r.aliases.some((a: any) => String(a).trim() === cleanQuery);
                }
                return false;
            });
            if (exactHits.length === 1) {
                return { status: 'resolved', place: toCandidate(exactHits[0]) };
            }
            if (exactHits.length > 1) {
                return {
                    status: 'ambiguous',
                    ambiguity: {
                        role,
                        query: cleanQuery,
                        candidates: exactHits.slice(0, 8).map(toCandidate),
                    },
                };
            }
        }

        if (rows.length === 1) {
            return { status: 'resolved', place: toCandidate(rows[0]) };
        }

        return {
            status: 'ambiguous',
            ambiguity: {
                role,
                query: cleanQuery,
                candidates: rows.slice(0, 8).map(toCandidate),
            },
        };
    }

    private async fetchSuggestionsByType(type?: string, limit = 4): Promise<string[]> {
        try {
            const rows = await this.routePlannerService.searchPlaces(undefined, type, limit);
            return rows.map((r: any) => String(r.name)).slice(0, limit);
        } catch {
            return [];
        }
    }

    private contextDock(context?: RouteChatContextDto): PlaceCandidate | null {
        if (!context?.dock) return null;
        const name = context.dock.name?.trim() || '';
        return {
            id: 'context-dock',
            name: name && !isPlaceholderPlaceName(name) ? name : '地图选定机巢',
            type: 'takeoff',
            lon: Number(context.dock.lon),
            lat: Number(context.dock.lat),
        };
    }

    private contextTo(context?: RouteChatContextDto): PlaceCandidate | null {
        if (!context?.to) return null;
        const name = context.to.name?.trim() || '';
        return {
            id: 'context-to',
            name: name && !isPlaceholderPlaceName(name) ? name : '地图选定终点',
            type: 'poi',
            lon: Number(context.to.lon),
            lat: Number(context.to.lat),
        };
    }

    private contextTargets(context?: RouteChatContextDto): PlaceCandidate[] {
        return (context?.viaPoints || []).map((p, idx) => ({
            id: `context-target-${idx}`,
            name: p.name && !isPlaceholderPlaceName(p.name) ? p.name.trim() : `巡检点${idx + 1}`,
            type: 'poi',
            lon: Number(p.lon),
            lat: Number(p.lat),
        }));
    }

    private buildPlannedReply(params: {
        isClosedLoop: boolean;
        dockName: string;
        targetNames: string[];
        toName?: string | null;
        viaRoads: string[];
        cruiseHeight: number;
        heightMode: 'RELATIVE' | 'ASL';
        speed: number;
        routeResult: any;
        warnings: string[];
    }): string {
        const report = params.routeResult?.validationReport;
        const totalDistanceM = Number(report?.totalDistanceM ?? 0);
        const estimatedTimeSec = Number(report?.estimatedTimeSec ?? 0);
        const waypointCount = Number(report?.waypointCount ?? params.routeResult?.waypoints?.length ?? 0);
        const passed = Boolean(report?.passed);
        const isSimulated = Boolean(report?.isSimulated);

        const heightText =
            params.heightMode === 'ASL' ? `${params.cruiseHeight}m ASL` : `相对起飞点 ${params.cruiseHeight}m`;
        const targetText = params.isClosedLoop
            ? params.targetNames.join(' → ')
            : [...params.targetNames, params.toName].filter(Boolean).join(' → ');
        const roadText = params.viaRoads.length > 0 ? `，优先沿 ${params.viaRoads.join('、')}` : '';

        const lines = [
            `已完成${params.isClosedLoop ? '机巢闭环' : '单程'}航线规划：${params.dockName} → ${targetText}${params.isClosedLoop ? ` → ${params.dockName}` : ''}${roadText}。`,
            `飞行参数：${heightText}，巡航速度 ${params.speed}m/s。`,
            `规划结果：总里程 ${formatDistance(totalDistanceM)}，预计耗时 ${formatDuration(estimatedTimeSec)}，航点数 ${waypointCount} 个。`,
            `合规校验：${passed ? '已通过' : '存在阻断项'}${isSimulated ? '（含模拟禁飞区/障碍物数据，仅供离线演示，不可用于真机起飞）' : ''}。`,
        ];
        if (params.warnings.length > 0) {
            lines.push(`备注：${params.warnings.join('；')}。`);
        }
        return lines.join('\n');
    }

    async execute(params: {
        message: string;
        toolCalls: LlmToolCall[];
        context?: RouteChatContextDto;
        confirmSelections: ConfirmPlaceSelectionDto[];
        intentSource: IntentSource;
        strippedForbiddenFields: string[];
    }): Promise<RouteChatResponse> {
        const { message, toolCalls, context, confirmSelections, intentSource, strippedForbiddenFields } = params;
        const warnings: string[] = [];
        const resolvedPlaces: ResolvedPlaces = { dock: null, targets: [], to: null, viaRoads: [] };
        const summary = emptySummary();
        const forbiddenOpt = strippedForbiddenFields.length ? { strippedForbiddenFields } : {};

        // 0. 重置工具优先
        if (toolCalls.some(c => c.name === 'reset_route')) {
            summary.actionHint = 'reset';
            return {
                status: 'need_info',
                action: 'reset',
                reply: '已清空当前规划意图。请告诉我起点、终点或巡检目标点，以及期望的飞行高度和速度。',
                intentSource,
                parsedIntent: summary,
                questions: [
                    {
                        field: 'reset',
                        label: '重新规划',
                        prompt: '可直接输入示例指令开始规划',
                        suggestions: ['从迎泽公园起飞到太原南站，高度120m，速度10m/s'],
                    },
                ],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                ...forbiddenOpt,
            };
        }

        // 1. 纯只读查询工具
        if (toolCalls.length === 1 && toolCalls[0].name === 'get_current_route') {
            summary.actionHint = 'query';
            return {
                status: 'chat',
                reply: buildRouteQueryReply(context),
                intentSource,
                parsedIntent: summary,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                ...forbiddenOpt,
            };
        }

        const hasRouteChangingCall = toolCalls.some(
            c =>
                c.name === 'plan_new_route' ||
                c.name === 'update_endpoint' ||
                c.name === 'edit_targets' ||
                c.name === 'update_flight_params',
        );
        const actionOps: ActionOpIntent[] = toolCalls
            .filter(c => c.name === 'update_waypoint_actions')
            .flatMap(c => (Array.isArray(c.arguments.ops) ? (c.arguments.ops as ActionOpIntent[]) : []));
        summary.actionOps = actionOps;

        const hasCurrentRoute = Boolean(context?.currentWaypoints && context.currentWaypoints.length >= 2);
        const ctxDock = this.contextDock(context);
        const ctxTo = this.contextTo(context);
        const ctxTargets = this.contextTargets(context);

        const beforeSig = hasCurrentRoute
            ? buildStateSignature({
                  dock: ctxDock,
                  targets: ctxTargets,
                  to: ctxTo,
                  viaRoads: context?.viaRoads || [],
                  returnToHome: Boolean(context?.returnToHome ?? true),
                  avoidWarningZones: Boolean(context?.avoidWarningZones ?? false),
                  cruiseHeight: context?.cruiseHeight ?? null,
                  heightMode: context?.heightMode || 'RELATIVE',
                  speed: context?.speed ?? null,
                  safetyMargin: context?.safetyMargin ?? 30,
                  actionsSig: waypointActionsSig(context?.currentWaypoints),
              })
            : null;

        // 2. 纯航点动作快路径（不重跑 A*，保留手动拖拽坐标）
        if (!hasRouteChangingCall && actionOps.length > 0 && hasCurrentRoute) {
            try {
                resolvedPlaces.dock = ctxDock;
                resolvedPlaces.targets = ctxTargets;
                resolvedPlaces.to = ctxTo;
                resolvedPlaces.viaRoads = context?.viaRoads || [];

                const clonedWps = context!.currentWaypoints!.map(w => ({
                    ...w,
                    actions: sanitizeWaypointActions(w.actions),
                }));
                const isLoop = Boolean(
                    context?.returnToHome ??
                        (clonedWps.length >= 3 && haversineDistanceM(clonedWps[0], clonedWps[clonedWps.length - 1]) < 5),
                );
                const applied = applyActionOpsToWaypoints({
                    waypoints: clonedWps,
                    actionOps,
                    isClosedLoop: isLoop,
                    dock: ctxDock,
                    targets: ctxTargets,
                    to: ctxTo,
                });
                warnings.push(...applied.warnings);

                // 无变更守卫：动作没有任何实际变化（如地名未匹配或本身已如此）时不假装成功
                const afterActionsSig = waypointActionsSig(clonedWps);
                if (afterActionsSig === waypointActionsSig(context?.currentWaypoints)) {
                    const reason = applied.warnings.length
                        ? applied.warnings.join('；')
                        : '当前航点动作与您的要求一致，没有产生新的变更';
                    return {
                        status: 'chat',
                        reply: `未修改航点动作：${reason}。`,
                        intentSource,
                        parsedIntent: summary,
                        questions: [],
                        ambiguities: [],
                        resolvedPlaces,
                        warnings,
                        ...forbiddenOpt,
                    };
                }

                const validated = await this.routePlannerService.validateExistingRoute({
                    waypoints: clonedWps,
                    heightMode: context?.heightMode || 'RELATIVE',
                    safetyMargin: context?.safetyMargin ?? 30,
                    speed: context?.speed ?? 10,
                });

                const replyLines = ['已更新航点动作（未重新规划航线）：'];
                replyLines.push(
                    ...(applied.summaries.length ? applied.summaries.map(s => `• ${s}`) : ['• 未匹配到可更新的目标航点']),
                );
                if (applied.warnings.length) {
                    replyLines.push(`备注：${applied.warnings.join('；')}。`);
                }

                return {
                    status: 'planned',
                    reply: replyLines.join('\n'),
                    intentSource,
                    parsedIntent: summary,
                    questions: [],
                    ambiguities: [],
                    resolvedPlaces,
                    warnings,
                    routeResult: {
                        ...validated,
                        returnToHome: isLoop,
                        heightMode: context?.heightMode || 'RELATIVE',
                        cruiseHeight: context?.cruiseHeight ?? 120,
                        safetyMarginM: context?.safetyMargin ?? 30,
                        actionOnlyUpdate: true,
                    },
                    ...forbiddenOpt,
                };
            } catch (err: any) {
                return {
                    status: 'error',
                    errorCode: 'ACTION_UPDATE_FAILED',
                    reply: err?.message || '更新航点动作失败，请稍后重试。',
                    intentSource,
                    parsedIntent: summary,
                    questions: [],
                    ambiguities: [],
                    resolvedPlaces,
                    warnings,
                    ...forbiddenOpt,
                };
            }
        }

        // 若没有航线却只让改动作，友好提示
        if (!hasRouteChangingCall && actionOps.length > 0 && !hasCurrentRoute) {
            return {
                status: 'chat',
                reply: '当前地图上还没有航线，先告诉我“从哪到哪”规划出航线后，再设置航点动作吧～',
                intentSource,
                parsedIntent: summary,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                ...forbiddenOpt,
            };
        }

        // 3. 顺序应用写操作工具到草稿状态（支持单轮多 tool_calls！）
        const planCall = toolCalls.find(c => c.name === 'plan_new_route');
        let dockState: PlaceCandidate | null = ctxDock;
        let targetsState: PlaceCandidate[] = ctxTargets.slice();
        let toState: PlaceCandidate | null = ctxTo;
        let viaRoadCandidates: string[] = (context?.viaRoads || []).slice();
        let returnToHome: boolean | null = typeof context?.returnToHome === 'boolean' ? context.returnToHome : null;
        let avoidWarningZones: boolean = Boolean(context?.avoidWarningZones ?? false);
        let cruiseHeight: number | null = context?.cruiseHeight ?? null;
        let heightMode: 'RELATIVE' | 'ASL' = context?.heightMode === 'ASL' ? 'ASL' : 'RELATIVE';
        let speed: number | null = context?.speed ?? null;
        let safetyMargin: number = context?.safetyMargin ?? 30;

        const ambiguities: ChatAmbiguity[] = [];
        const unmatchedEntries: UnmatchedPlaceEntry[] = [];
        const notFoundNames: string[] = [];

        const recordUnmatched = (role: 'dock' | 'target' | 'to', query: string) => {
            if (!notFoundNames.includes(query)) notFoundNames.push(query);
            if (!unmatchedEntries.some(e => e.role === role && e.query === query)) {
                unmatchedEntries.push({ role, query });
            }
        };

        const resolvePlaceOrReuse = async (
            role: 'dock' | 'target' | 'to',
            query: string,
            existingPool: PlaceCandidate[],
        ): Promise<PlaceCandidate | null> => {
            const qKey = normalizePlaceKey(query);
            const hitCtx = existingPool.find(
                p => p.name && !isPlaceholderPlaceName(p.name) && (p.name.trim() === query || (qKey && normalizePlaceKey(p.name) === qKey)),
            );
            if (hitCtx) return hitCtx;

            const res = await this.resolveSinglePlace(role, query, confirmSelections);
            if (res.status === 'resolved') return res.place;
            if (res.status === 'ambiguous') ambiguities.push(res.ambiguity);
            else recordUnmatched(role, res.query);
            return null;
        };

        try {
            // 3a. 若有 plan_new_route，且明确给了新起终点/目标点，则不再偷偷继承旧巡检点
            if (planCall) {
                const a = planCall.arguments;
                const hasFreshPlaces = Boolean(
                    a.start_name || a.end_name || (Array.isArray(a.target_names) && a.target_names.length > 0),
                );
                if (hasFreshPlaces) {
                    targetsState = [];
                }
                if (a.start_name) {
                    summary.dockName = a.start_name;
                    dockState = await resolvePlaceOrReuse('dock', a.start_name, ctxDock ? [ctxDock] : []);
                }
                if (Array.isArray(a.target_names) && a.target_names.length > 0) {
                    summary.targetNames = a.target_names;
                    const resolvedTargets: PlaceCandidate[] = [];
                    for (const name of a.target_names) {
                        const pt = await resolvePlaceOrReuse('target', name, ctxTargets);
                        if (pt && !resolvedTargets.some(t => t.id === pt.id)) resolvedTargets.push(pt);
                    }
                    targetsState = resolvedTargets;
                }
                if (a.end_name) {
                    summary.toName = a.end_name;
                    toState = await resolvePlaceOrReuse('to', a.end_name, ctxTo ? [ctxTo] : []);
                    if (a.return_to_home === undefined) returnToHome = false;
                } else if (hasFreshPlaces && a.return_to_home === true) {
                    toState = null;
                    returnToHome = true;
                } else if (hasFreshPlaces && a.start_name && targetsState.length > 0 && a.return_to_home === undefined) {
                    // 单程上下文里“从 A 到 B”若模型只填了 target_names，按单程终点处理，避免拼接旧默认终点
                    if (context?.returnToHome === false && targetsState.length === 1 && !a.end_name) {
                        toState = targetsState[0];
                        targetsState = [];
                        returnToHome = false;
                    }
                }
                if (Array.isArray(a.via_road_names)) {
                    viaRoadCandidates = a.via_road_names;
                    summary.viaRoadNames = a.via_road_names;
                }
                if (typeof a.return_to_home === 'boolean') {
                    returnToHome = a.return_to_home;
                    summary.returnToHome = a.return_to_home;
                }
                if (typeof a.avoid_warning_zones === 'boolean') {
                    avoidWarningZones = a.avoid_warning_zones;
                    summary.avoidWarningZones = a.avoid_warning_zones;
                }
                if (typeof a.cruise_height === 'number') {
                    cruiseHeight = a.cruise_height;
                    summary.cruiseHeight = a.cruise_height;
                }
                if (a.height_mode === 'RELATIVE' || a.height_mode === 'ASL') {
                    heightMode = a.height_mode;
                    summary.heightMode = a.height_mode;
                }
                if (typeof a.speed === 'number') {
                    speed = a.speed;
                    summary.speed = a.speed;
                }
                if (typeof a.safety_margin === 'number') {
                    safetyMargin = a.safety_margin;
                    summary.safetyMargin = a.safety_margin;
                }
            }

            // 3b. update_endpoint（改起点/终点：最清晰、最不易出错的原子操作）
            for (const call of toolCalls.filter(c => c.name === 'update_endpoint')) {
                const { role, place_name } = call.arguments;
                if (role === 'start') {
                    summary.dockName = place_name;
                    dockState = await resolvePlaceOrReuse('dock', place_name, ctxDock ? [ctxDock] : []);
                } else if (role === 'end') {
                    summary.toName = place_name;
                    toState = await resolvePlaceOrReuse('to', place_name, ctxTo ? [ctxTo] : []);
                    returnToHome = false;
                    summary.returnToHome = false;
                    // 确保新终点不会重复留在巡检点列表中
                    const endKey = normalizePlaceKey(place_name);
                    targetsState = targetsState.filter(t => {
                        if (toState && t.id && !t.id.startsWith('context-') && t.id === toState.id) return false;
                        return !endKey || normalizePlaceKey(t.name) !== endKey;
                    });
                }
            }

            // 3c. edit_targets（增/插/删/换巡检点）
            for (const call of toolCalls.filter(c => c.name === 'edit_targets')) {
                const op = call.arguments.op as 'add' | 'insert_before' | 'remove' | 'replace';
                const names: string[] = call.arguments.place_names || [];
                const anchorName: string | undefined = call.arguments.anchor_name;

                if (op === 'remove') {
                    const beforeLen = targetsState.length;
                    targetsState = targetsState.filter(t => {
                        const tk = normalizePlaceKey(t.name);
                        return !names.some(n => {
                            const nk = normalizePlaceKey(n);
                            return nk && tk && (tk === nk || tk.includes(nk) || nk.includes(tk));
                        });
                    });
                    if (targetsState.length === beforeLen) {
                        warnings.push(`当前巡检点中未找到「${names.join('、')}」`);
                    }
                    continue;
                }

                const resolved: PlaceCandidate[] = [];
                for (const name of names) {
                    const pt = await resolvePlaceOrReuse('target', name, ctxTargets);
                    if (pt) resolved.push(pt);
                }

                if (op === 'replace') {
                    targetsState = resolved;
                } else if (op === 'add') {
                    for (const pt of resolved) {
                        if (!targetsState.some(t => haversineDistanceM(t, pt) < 5)) {
                            targetsState.push(pt);
                        }
                    }
                } else if (op === 'insert_before') {
                    let insertIdx = targetsState.length;
                    if (anchorName) {
                        const ak = normalizePlaceKey(anchorName);
                        const hitIdx = targetsState.findIndex(t => {
                            const tk = normalizePlaceKey(t.name);
                            return tk && ak && (tk === ak || tk.includes(ak) || ak.includes(tk));
                        });
                        if (hitIdx >= 0) insertIdx = hitIdx;
                    }
                    const toInsert = resolved.filter(pt => !targetsState.some(t => haversineDistanceM(t, pt) < 5));
                    targetsState.splice(insertIdx, 0, ...toInsert);
                }
            }

            // 3d. update_flight_params
            for (const call of toolCalls.filter(c => c.name === 'update_flight_params')) {
                const a = call.arguments;
                if (typeof a.cruise_height === 'number') {
                    cruiseHeight = a.cruise_height;
                    summary.cruiseHeight = a.cruise_height;
                }
                if (a.height_mode === 'RELATIVE' || a.height_mode === 'ASL') {
                    heightMode = a.height_mode;
                    summary.heightMode = a.height_mode;
                }
                if (typeof a.speed === 'number') {
                    speed = a.speed;
                    summary.speed = a.speed;
                }
                if (typeof a.safety_margin === 'number') {
                    safetyMargin = a.safety_margin;
                    summary.safetyMargin = a.safety_margin;
                }
                if (typeof a.return_to_home === 'boolean') {
                    returnToHome = a.return_to_home;
                    summary.returnToHome = a.return_to_home;
                }
                if (typeof a.avoid_warning_zones === 'boolean') {
                    avoidWarningZones = a.avoid_warning_zones;
                    summary.avoidWarningZones = a.avoid_warning_zones;
                }
                if (Array.isArray(a.via_road_names)) {
                    viaRoadCandidates = a.via_road_names;
                    summary.viaRoadNames = a.via_road_names;
                }
            }

            // 3e. 沿途道路校验
            if (viaRoadCandidates.length > 0) {
                const matchedRoads: string[] = [];
                for (const road of viaRoadCandidates) {
                    const rows = await this.routePlannerService.searchRoads(road, 3);
                    if (rows.length > 0 && rows[0]?.name) {
                        matchedRoads.push(String(rows[0].name));
                    } else {
                        warnings.push(`路网库未匹配到「${road}」，已按常规避障规划`);
                    }
                }
                resolvedPlaces.viaRoads = dedupeStrings(matchedRoads, 6);
            }
        } catch (err: any) {
            const msg = err instanceof ServiceUnavailableException ? err.message : `空间地点检索失败：${err?.message || err}`;
            return {
                status: 'error',
                errorCode: 'GEO_DB_UNAVAILABLE',
                reply: msg,
                intentSource,
                parsedIntent: summary,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                ...forbiddenOpt,
            };
        }

        resolvedPlaces.dock = dockState;
        resolvedPlaces.targets = targetsState;
        resolvedPlaces.to = toState;

        // 4. 若存在本地歧义或未命中（待浏览器天地图检索），透出 pendingToolCalls 挂起！
        //    第 2 轮前端带着 pendingToolCalls + confirmPlaceSelections 回来，直接跳过 LLM！
        if (ambiguities.length > 0) {
            const labels = ambiguities.map(a => `「${a.query}」（${a.candidates.length}个候选）`).join('、');
            return {
                status: 'need_disambiguation',
                reply: `检测到以下地点有多个匹配项：${labels}。请点击候选位置确认具体坐标。`,
                intentSource,
                parsedIntent: summary,
                questions: [],
                ambiguities,
                resolvedPlaces,
                warnings,
                pendingToolCalls: toolCalls,
                ...(unmatchedEntries.length ? { unmatchedPlaces: unmatchedEntries } : {}),
                ...forbiddenOpt,
            };
        }

        if (unmatchedEntries.length > 0) {
            const samples = await this.fetchSuggestionsByType(undefined, 4);
            return {
                status: 'need_info',
                reply: `地点库中未找到：${notFoundNames.join('、')}，请换用具体地标名称或从地图点选。`,
                intentSource,
                parsedIntent: summary,
                questions: [
                    {
                        field: 'place_not_found',
                        label: '地点未找到',
                        prompt: `地点库中未找到：${notFoundNames.join('、')}`,
                        suggestions: samples,
                    },
                ],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                unmatchedPlaces: unmatchedEntries,
                pendingToolCalls: toolCalls,
                ...forbiddenOpt,
            };
        }

        // 5. 计算闭环/单程模式 + 去重相邻重复点
        let isClosedLoop = true;
        if (returnToHome === false) isClosedLoop = false;
        else if (returnToHome === true) isClosedLoop = true;
        else if (toState && dockState) isClosedLoop = haversineDistanceM(dockState, toState) < 5;

        if (targetsState.length > 1) {
            const deduped: PlaceCandidate[] = [];
            for (const pt of targetsState) {
                const prev = deduped[deduped.length - 1];
                if (prev && haversineDistanceM(prev, pt) < 5) continue;
                deduped.push(pt);
            }
            targetsState = deduped;
        }
        if (!isClosedLoop && toState) {
            const endPt = toState;
            targetsState = targetsState.filter(t => {
                if (t.id && endPt.id && !t.id.startsWith('context-') && !endPt.id.startsWith('context-') && t.id === endPt.id) {
                    return false;
                }
                return haversineDistanceM(t, endPt) >= 5;
            });
        }
        resolvedPlaces.targets = targetsState;
        summary.returnToHome = isClosedLoop;

        // 6. 缺失必要参数追问
        const questions: ChatQuestion[] = [];
        if (!dockState) {
            const dockSuggestions = await this.fetchSuggestionsByType('takeoff', 3);
            questions.push({
                field: 'dock',
                label: '起降机巢',
                prompt: '请指定起降机巢位置',
                suggestions: dockSuggestions.length ? dockSuggestions : ['迎泽公园南门广场'],
            });
        }
        const hasTargetOrTo = isClosedLoop ? targetsState.length > 0 : Boolean(toState || targetsState.length > 0);
        if (!hasTargetOrTo) {
            const poiSuggestions = await this.fetchSuggestionsByType('poi', 4);
            questions.push({
                field: 'target',
                label: isClosedLoop ? '巡检目标' : '目标终点',
                prompt: isClosedLoop ? '请补充至少 1 个巡检目标点' : '请指定飞行终点或巡检目标点',
                suggestions: poiSuggestions.length ? poiSuggestions : ['太原站', '五一广场', '柳巷'],
            });
        }

        // ASL < 500m 安全护栏
        if (
            heightMode === 'ASL' &&
            cruiseHeight !== null &&
            cruiseHeight < 500 &&
            !/(?:海拔|ASL|绝对高度)/i.test(message)
        ) {
            heightMode = 'RELATIVE';
            summary.heightMode = 'RELATIVE';
            warnings.push(`未提及海拔/ASL 且高度 ${cruiseHeight}m 小于地面海拔，已自动按相对起飞高度模式规划`);
        }

        if (cruiseHeight === null) {
            questions.push({
                field: 'cruiseHeight',
                label: '巡航高度',
                prompt: '请确认巡航高度（建议相对起飞点 120m）',
                suggestions: ['高度120m', '高度100m', '高度150m'],
            });
        }
        if (speed === null) {
            questions.push({
                field: 'speed',
                label: '巡航速度',
                prompt: '请确认巡航速度（建议 10m/s）',
                suggestions: ['速度10m/s', '速度8m/s', '速度12m/s'],
            });
        }

        if (questions.length > 0) {
            return {
                status: 'need_info',
                reply: questions.map(q => q.prompt).join('；') + '。',
                intentSource,
                parsedIntent: summary,
                questions,
                ambiguities: [],
                resolvedPlaces,
                warnings,
                ...forbiddenOpt,
            };
        }

        // 7. 无变更守卫：若修改后与当前航线参数/坐标/动作完全一致，禁止弹虚假“已生成合规航线”绿卡！
        if (beforeSig && actionOps.length === 0) {
            const afterSig = buildStateSignature({
                dock: dockState,
                targets: targetsState,
                to: toState,
                viaRoads: resolvedPlaces.viaRoads,
                returnToHome: isClosedLoop,
                avoidWarningZones,
                cruiseHeight,
                heightMode,
                speed,
                safetyMargin,
                actionsSig: waypointActionsSig(context?.currentWaypoints),
            });
            if (afterSig === beforeSig) {
                return {
                    status: 'chat',
                    reply: '未检测到有效变更（起终点、巡检点与飞行参数和当前航线一致），航线保持不变。若要调整请说明新的地点或数值。',
                    intentSource,
                    parsedIntent: summary,
                    questions: [],
                    ambiguities: [],
                    resolvedPlaces,
                    warnings,
                    ...forbiddenOpt,
                };
            }
        }

        // 8. 确定性 A* 规划 + 继承已有航点动作 + 挂载本轮新动作
        const planPayload: any = {
            from: { lon: dockState!.lon, lat: dockState!.lat },
            viaRoads: resolvedPlaces.viaRoads,
            cruiseHeight: cruiseHeight!,
            heightMode,
            speed: speed!,
            safetyMargin,
            returnToHome: isClosedLoop,
            avoidWarningZones,
        };

        let viaPointsForPlan = targetsState;
        let toForPlan = toState;
        if (!isClosedLoop && !toForPlan && viaPointsForPlan.length > 0) {
            toForPlan = viaPointsForPlan[viaPointsForPlan.length - 1];
            viaPointsForPlan = viaPointsForPlan.slice(0, -1);
            resolvedPlaces.to = toForPlan;
            resolvedPlaces.targets = viaPointsForPlan;
        }
        if (viaPointsForPlan.length > 0) {
            planPayload.viaPoints = viaPointsForPlan.map(p => ({ lon: p.lon, lat: p.lat }));
        }
        if (!isClosedLoop && toForPlan) {
            planPayload.to = { lon: toForPlan.lon, lat: toForPlan.lat };
        }

        try {
            const routeResult = await this.routePlannerService.planRoute(planPayload);
            routeResult.returnToHome = isClosedLoop;

            if (Array.isArray(routeResult?.waypoints)) {
                inheritActionsFromPrevious(routeResult.waypoints, context?.currentWaypoints);
                if (actionOps.length > 0) {
                    const applied = applyActionOpsToWaypoints({
                        waypoints: routeResult.waypoints,
                        actionOps,
                        isClosedLoop,
                        dock: dockState,
                        targets: viaPointsForPlan,
                        to: toForPlan,
                    });
                    warnings.push(...applied.warnings);
                    if (applied.summaries.length > 0) {
                        warnings.push(`航点动作：${applied.summaries.join('；')}`);
                    }
                }
            }

            summary.cruiseHeight = cruiseHeight;
            summary.heightMode = heightMode;
            summary.speed = speed;
            summary.safetyMargin = safetyMargin;
            summary.avoidWarningZones = avoidWarningZones;

            const unfollowedRoads: string[] = Array.isArray(routeResult?.unfollowedViaRoads)
                ? routeResult.unfollowedViaRoads
                : [];
            if (unfollowedRoads.length > 0) {
                warnings.push(
                    `因绕行较远或道路不衔接，当前航线未实际经过「${unfollowedRoads.join('、')}」；如需必经，请指定该路上的具体地标或地图点选途经点`,
                );
            }
            const followedRoads = resolvedPlaces.viaRoads.filter(r => !unfollowedRoads.includes(r));

            const reply = this.buildPlannedReply({
                isClosedLoop,
                dockName: dockState!.name,
                targetNames: viaPointsForPlan.map(t => t.name),
                toName: toForPlan?.name || null,
                viaRoads: followedRoads,
                cruiseHeight: cruiseHeight!,
                heightMode,
                speed: speed!,
                routeResult,
                warnings,
            });

            return {
                status: 'planned',
                reply,
                intentSource,
                parsedIntent: summary,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                routeResult,
                ...forbiddenOpt,
            };
        } catch (err: any) {
            return {
                status: 'error',
                errorCode: 'ROUTE_PLAN_FAILED',
                reply: err?.message || '航线规划失败，请调整起终点、巡航高度或安全余量后重试。',
                intentSource,
                parsedIntent: summary,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                ...forbiddenOpt,
            };
        }
    }
}
