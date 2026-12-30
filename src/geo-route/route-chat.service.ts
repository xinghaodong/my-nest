import { Injectable, Logger } from '@nestjs/common';
import { LlmChatMessage, LlmToolCall, useAgentLlm } from '../common/llm/use-agent-llm';
import { sanitizeWaypointActions } from './planner/waypoint-actions';
import { RouteChatContextDto, RouteChatDto } from './dto/route-chat.dto';
import { RoutePlannerService } from './route-planner.service';
import {
    SUSPICIOUS_COORD_RE,
    dedupeNearbySameNamePlaces,
    fuzzyMatchPlaces,
    isPlaceholderPlaceName,
    normalizePlaceKey,
} from './agent/place-matcher';
import {
    DEFAULT_CHAT_REPLY,
    ROUTE_AGENT_SYSTEM_PROMPT,
    ROUTE_AGENT_TOOLS,
    sanitizeToolCalls,
} from './agent/route-agent.tools';
import { buildFallbackToolCalls, isPureRouteQuery } from './agent/route-fallback.rules';
import {
    ChatAmbiguity,
    ChatQuestion,
    ChatStatus,
    IntentSource,
    ParsedRouteIntentSummary,
    PlaceCandidate,
    ResolvedPlaces,
    RouteChatResponse,
    RouteToolExecutor,
    UnmatchedPlaceEntry,
} from './agent/route-tool-executor';

export {
    isPlaceholderPlaceName,
    normalizePlaceKey,
    fuzzyMatchPlaces,
    dedupeNearbySameNamePlaces,
    isPureRouteQuery,
    ChatStatus,
    IntentSource,
    PlaceCandidate,
    UnmatchedPlaceEntry,
    ChatQuestion,
    ChatAmbiguity,
    ResolvedPlaces,
    ParsedRouteIntentSummary,
    RouteChatResponse,
};

function buildSafeContextSummary(context?: RouteChatContextDto): Record<string, any> {
    const rawDockName = context?.dock?.name?.trim() || '';
    const dockIsPlaceholder = Boolean(context?.dock) && isPlaceholderPlaceName(rawDockName);
    const rawToName = context?.to?.name?.trim() || '';
    const toIsPlaceholder = Boolean(context?.to) && isPlaceholderPlaceName(rawToName);
    const realViaNames = (context?.viaPoints || [])
        .map(p => p.name?.trim())
        .filter((n): n is string => Boolean(n) && !isPlaceholderPlaceName(n));

    const ctxWps = Array.isArray(context?.currentWaypoints) ? context.currentWaypoints : [];
    const lastWp = ctxWps.length > 0 ? ctxWps[ctxWps.length - 1] : null;

    return {
        hasDock: Boolean(context?.dock),
        dockName: context?.dock && !dockIsPlaceholder ? rawDockName : null,
        hasTo: Boolean(context?.to),
        toName: context?.to && !toIsPlaceholder ? rawToName : null,
        viaPointCount: context?.viaPoints?.length || 0,
        viaPointNames: realViaNames,
        viaRoads: context?.viaRoads || [],
        returnToHome: context?.returnToHome ?? null,
        avoidWarningZones: context?.avoidWarningZones ?? null,
        cruiseHeight: context?.cruiseHeight ?? null,
        heightMode: context?.heightMode ?? null,
        speed: context?.speed ?? null,
        safetyMargin: context?.safetyMargin ?? null,
        hasCurrentRoute: ctxWps.length >= 2,
        ...(context?.savedRouteName ? { savedRouteName: context.savedRouteName } : {}),
        ...(ctxWps.length >= 2
            ? {
                  currentWaypointCount: ctxWps.length,
                  configuredActionWaypointCount: ctxWps.filter(w => sanitizeWaypointActions(w.actions).length > 0).length,
                  endpointActions: lastWp ? sanitizeWaypointActions(lastWp.actions) : [],
              }
            : {}),
    };
}

function emptyChatResponse(reply: string, intentSource: IntentSource, strippedForbiddenFields: string[]): RouteChatResponse {
    return {
        status: 'chat',
        reply,
        intentSource,
        parsedIntent: {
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
            actionHint: 'chat',
            chatReply: reply,
            missingFields: [],
        },
        questions: [],
        ambiguities: [],
        resolvedPlaces: { dock: null, targets: [], to: null, viaRoads: [] },
        warnings: [],
        ...(strippedForbiddenFields.length ? { strippedForbiddenFields } : {}),
    };
}

@Injectable()
export class RouteChatService {
    private readonly logger = new Logger(RouteChatService.name);
    private readonly executor: RouteToolExecutor;

    constructor(private readonly routePlannerService: RoutePlannerService) {
        this.executor = new RouteToolExecutor(routePlannerService);
    }

    async chat(dto: RouteChatDto): Promise<RouteChatResponse> {
        const message = (dto.message || '').trim();
        const history = dto.history || [];
        const context = dto.context;
        const confirmSelections = dto.confirmPlaceSelections || [];

        // 无状态断点恢复：用户点选消歧/天地图候选后，前端回传 pendingToolCalls + placeId，直接跳过 LLM！
        if (Array.isArray(dto.pendingToolCalls) && dto.pendingToolCalls.length > 0) {
            const { calls, strippedForbiddenFields } = sanitizeToolCalls(dto.pendingToolCalls);
            if (calls.length > 0) {
                this.logger.log(`▶️ [RouteChat] 无状态恢复 pendingToolCalls (${calls.map(c => c.name).join(', ')})，跳过 LLM 调用`);
                return this.executor.execute({
                    message,
                    toolCalls: calls,
                    context,
                    confirmSelections,
                    intentSource: 'llm',
                    strippedForbiddenFields,
                });
            }
        }

        const disableLlm = String(process.env.ROUTE_CHAT_DISABLE_LLM || '').toLowerCase() === 'true';
        let toolCalls: LlmToolCall[] = [];
        let chatReply: string | null = null;
        let intentSource: IntentSource = 'rule-fallback';
        let strippedForbiddenFields: string[] = [];

        if (!disableLlm) {
            try {
                const llm = useAgentLlm('航线规划助手');
                const safeCtx = buildSafeContextSummary(context);
                const messages: LlmChatMessage[] = [
                    { role: 'system', content: ROUTE_AGENT_SYSTEM_PROMPT },
                    { role: 'system', content: `当前航线上下文（不含坐标）：${JSON.stringify(safeCtx)}` },
                    ...history.slice(-6).map(h => ({
                        role: h.role,
                        content: String(h.content || '').slice(0, 300),
                    })),
                    { role: 'user', content: message },
                ];

                const resp = await llm.callModelWithTools(messages, ROUTE_AGENT_TOOLS, {
                    temperature: 0.1,
                    timeoutMs: 40000,
                });

                const sanitized = sanitizeToolCalls(resp.toolCalls);
                toolCalls = sanitized.calls;
                strippedForbiddenFields = sanitized.strippedForbiddenFields;
                intentSource = 'llm';

                if (strippedForbiddenFields.length > 0) {
                    this.logger.warn(
                        `🛡️ [RouteChat] 已拦截并剥离 LLM 越界字段: ${strippedForbiddenFields.join(', ')}`,
                    );
                }

                // 若模型未调工具但用户是纯只读航线问句，切回零幻觉确定性查询工具
                if (toolCalls.length === 0 && isPureRouteQuery(message)) {
                    toolCalls = [{ id: 'guard_query', name: 'get_current_route', arguments: {} }];
                } else if (toolCalls.length === 0) {
                    const cleanReply = resp.content.trim().slice(0, 200);
                    chatReply =
                        cleanReply && !SUSPICIOUS_COORD_RE.test(cleanReply) ? cleanReply : DEFAULT_CHAT_REPLY;
                }
            } catch (err: any) {
                this.logger.warn(`⚠️ [RouteChat] ToolCall LLM 调用失败，降级到精简规则兜底: ${err?.message || err}`);
                const fb = buildFallbackToolCalls(message);
                toolCalls = fb.toolCalls;
                chatReply = fb.chatReply;
                intentSource = 'rule-fallback';
            }
        } else {
            const fb = buildFallbackToolCalls(message);
            toolCalls = fb.toolCalls;
            chatReply = fb.chatReply;
            intentSource = 'rule-fallback';
        }

        if (toolCalls.length === 0) {
            return emptyChatResponse(chatReply || DEFAULT_CHAT_REPLY, intentSource, strippedForbiddenFields);
        }

        return this.executor.execute({
            message,
            toolCalls,
            context,
            confirmSelections,
            intentSource,
            strippedForbiddenFields,
        });
    }
}
