import { LlmToolCall, LlmToolDefinition } from '../../common/llm/use-agent-llm';
import { cleanPlaceToken, cleanRoadToken, dedupeStrings, isPlaceholderPlaceName, parseFiniteInRange } from './place-matcher';
import { sanitizeActionOps } from './route-action-applier';

export const ALLOWED_TOOL_NAMES = new Set([
    'get_current_route',
    'plan_new_route',
    'update_endpoint',
    'edit_targets',
    'update_flight_params',
    'update_waypoint_actions',
    'reset_route',
]);

const FORBIDDEN_KEYS_LOWER = new Set([
    'lon',
    'lat',
    'lng',
    'long',
    'longitude',
    'latitude',
    'coord',
    'coords',
    'coordinate',
    'coordinates',
    'geometry',
    'geom',
    'geojson',
    'location',
    'point',
    'points',
    'waypoint',
    'waypoints',
    'route',
    'path',
    'totaldistancem',
    'totaldistance',
    'estimatedtimesec',
    'estimatedtime',
    'estimatedbatterypct',
    'remainingbatterypct',
    'battery',
    'distance',
    'duration',
]);

export const DEFAULT_CHAT_REPLY =
    '我是你的航线小熊助手～你可以直接说“从哪到哪、飞多高”，也可以随时让我改起点/终点/高度/速度/航点动作，或者问我当前航线有几个航点！';

export const ROUTE_AGENT_SYSTEM_PROMPT = `你是无人机航线规划系统的助手（适配 DJI Matrice 4TD 机巢无人机），人设是友善简洁的“航线小熊助手”。
请根据用户指令和当前上下文，精准选择调用以下工具；**若只是打招呼、问你是谁/能干嘛、问天气、致谢或普通闲聊，请不要调用任何工具，直接用 1~2 句自然友善的中文回复（≤120字，严禁编造坐标/里程/耗时/航点数）**。

【工具选择铁律】
1. 严禁编造或输出任何经纬度坐标、里程、耗时、电量、航点数。
2. 遇到“这/这个/那/那个 X”口语指示词时去掉指示词，只传真实地名。
3. **只读查看当前地图航线信息**（如“你能看到这条航线么”、“有几个航点”、“从哪到哪”、“多长/飞多高/速度多少”、“有没有动作”、“校验通过了吗”）→ 必须调用 \`get_current_route\`。
4. **改起点/出发地/起飞点/机巢** → 调用 \`update_endpoint(role="start", place_name)\`；**改终点/目的地** → 调用 \`update_endpoint(role="end", place_name)\`（绝不要把“终点改成 X”放到巡检点里！）。
5. **全新规划**（如“从 A 起飞去 B 高度 90m 速度 12m/s”）→ 调用 \`plan_new_route\`；只有明确说“沿/顺着/贴着 XX 路”才填 \`via_road_names\`。
6. **增删改巡检点**（如“加上 X”、“在 A 前面先去 B”、“去掉 X”）→ 调用 \`edit_targets\`。
7. **只改飞行参数**（高度/高度模式/速度/安全余量/闭环返航/警示区绕行/沿途道路）→ 调用 \`update_flight_params\`。
8. **航点动作概念边界**（调用 \`update_waypoint_actions\`）：
   - \`rotateYaw\` = 机身水平偏航方位角（北=0，东=90，南=180，西=-90），仅提及方位或偏航时填写；
   - \`gimbalPitch\` = 相机上下俯仰角（-90=正下/俯拍，-45=斜拍，0=正前/水平平视/朝前拍）；
   - \`hover\` = 原地悬停秒数（1~600）；
   - \`takePhoto\` = 拍照（表达俯拍/斜拍/平拍/朝前拍/拍照时一并带上）；
   - 只说“不要俯拍/改成朝前拍”时，只改 \`gimbalPitch=0\`，不要误改 \`rotateYaw\`；说“取消/删除某动作”时用 \`scope="clear"\` 并指定 \`clearMode\`。
9. 用户一句话同时包含多个操作（如“起点改成 A，高度改成 100m，终点悬停 5 秒”）时，请在**同一轮返回多个 tool_calls**。
10. 上下文中若某点只是地图选定坐标（\`name=null\`），不要把“地图/地图点/当前机巢”等占位词传给工具。
11. 用户输入可能来自语音转写，请结合太原地名与航线语境自动修正明显同音错字或口语数字（如“九十米”→90、“十二米每秒”→12），不要因为轻微错字直接拒答。`;

export const ROUTE_AGENT_TOOLS: LlmToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: 'get_current_route',
            description: '只读查询当前地图上已加载或已规划航线的真实信息（航点数、路径、高度、速度、动作、里程、耗时、校验状态）。不会修改或重算航线。',
            parameters: {
                type: 'object',
                properties: {},
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'plan_new_route',
            description: '从零规划一条新航线（或明确指定了全新起终点组合时使用）。',
            parameters: {
                type: 'object',
                properties: {
                    start_name: { type: 'string', description: '起飞/机巢地名（不含“起飞/出发/这/那”等词）' },
                    target_names: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '途径巡检点地名列表（按顺序）',
                    },
                    end_name: { type: 'string', description: '单程终点地名（若闭环返航则省略）' },
                    via_road_names: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '仅当用户明确说“沿/顺着/贴着 XX 路”时填写',
                    },
                    return_to_home: { type: 'boolean', description: '是否闭环返航机巢' },
                    avoid_warning_zones: { type: 'boolean', description: '是否绕开警示区' },
                    cruise_height: { type: 'number', description: '巡航高度（米，20~4500）' },
                    height_mode: { type: 'string', enum: ['RELATIVE', 'ASL'], description: '未明确说海拔/ASL 时填 RELATIVE 或省略' },
                    speed: { type: 'number', description: '飞行速度（m/s，1~21）' },
                    safety_margin: { type: 'number', description: '安全余量（米，10~200）' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_endpoint',
            description: '修改当前航线的起点（机巢/起飞点/出发地）或终点（目的地）。当用户说“把起点改成 X”、“终点换成 Y”时必须使用此工具。',
            parameters: {
                type: 'object',
                properties: {
                    role: {
                        type: 'string',
                        enum: ['start', 'end'],
                        description: 'start=修改起点/机巢/起飞点，end=修改终点/目的地（自动切为点对点）',
                    },
                    place_name: { type: 'string', description: '新起点或新终点的真实地名' },
                },
                required: ['role', 'place_name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'edit_targets',
            description: '增加、在某点前插入、删除或替换巡检目标点（不影响起点和终点）。',
            parameters: {
                type: 'object',
                properties: {
                    op: {
                        type: 'string',
                        enum: ['add', 'insert_before', 'remove', 'replace'],
                        description: 'add=追加巡检点，insert_before=插在 anchor_name 前，remove=删除指定巡检点，replace=整体替换为 place_names',
                    },
                    place_names: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '涉及的巡检点地名列表',
                    },
                    anchor_name: { type: 'string', description: '仅 insert_before 时必填：插入位置对应的后续地名' },
                },
                required: ['op', 'place_names'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_flight_params',
            description: '只修改飞行参数（高度、高度模式、速度、安全余量、返航模式、警示区绕行、沿途道路），保留当前起终点与巡检点。',
            parameters: {
                type: 'object',
                properties: {
                    cruise_height: { type: 'number', description: '飞行高度（米，20~4500）' },
                    height_mode: { type: 'string', enum: ['RELATIVE', 'ASL'] },
                    speed: { type: 'number', description: '飞行速度（m/s，1~21）' },
                    safety_margin: { type: 'number', description: '安全余量（米，10~200）' },
                    return_to_home: { type: 'boolean' },
                    avoid_warning_zones: { type: 'boolean' },
                    via_road_names: { type: 'array', items: { type: 'string' } },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_waypoint_actions',
            description: '设置或清空航点动作（航向角 rotateYaw / 云台俯仰 gimbalPitch / 悬停 hover / 拍照 takePhoto）。',
            parameters: {
                type: 'object',
                properties: {
                    ops: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                scope: {
                                    type: 'string',
                                    enum: ['target', 'all_targets', 'end', 'all', 'clear'],
                                },
                                targetName: { type: 'string', description: '仅 scope=target 或按地名 clear 时填写' },
                                clearMode: {
                                    type: 'string',
                                    enum: ['all', 'takePhoto', 'hover', 'gimbalPitch', 'rotateYaw'],
                                },
                                actions: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            type: {
                                                type: 'string',
                                                enum: ['rotateYaw', 'gimbalPitch', 'hover', 'takePhoto'],
                                            },
                                            headingDeg: { type: 'number', description: '北0 东90 南180 西-90' },
                                            pitchDeg: { type: 'number', description: '-90正下 -45斜拍 0朝前水平' },
                                            hoverTimeSec: { type: 'number', description: '1~600 秒' },
                                        },
                                        required: ['type'],
                                    },
                                },
                            },
                            required: ['scope'],
                        },
                    },
                },
                required: ['ops'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'reset_route',
            description: '清空重置当前航线与规划状态。',
            parameters: {
                type: 'object',
                properties: {},
            },
        },
    },
];

function collectForbiddenKeys(obj: unknown, prefix = '', found: Set<string> = new Set()): Set<string> {
    if (!obj || typeof obj !== 'object') return found;
    if (Array.isArray(obj)) {
        obj.forEach((item, idx) => collectForbiddenKeys(item, `${prefix}[${idx}]`, found));
        return found;
    }
    for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
        const lower = key.toLowerCase();
        const path = prefix ? `${prefix}.${key}` : key;
        if (FORBIDDEN_KEYS_LOWER.has(lower)) {
            found.add(path);
            continue;
        }
        if (val && typeof val === 'object') {
            collectForbiddenKeys(val, path, found);
        }
    }
    return found;
}

function cleanNameArg(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const stripped = raw.trim().replace(/^(?:这(?:个)?|那(?:个)?)\s*/, '');
    const cleaned = cleanPlaceToken(stripped);
    return cleaned && !isPlaceholderPlaceName(cleaned) ? cleaned : null;
}

function cleanNameArrayArg(raw: unknown, maxLen = 8): string[] {
    if (!Array.isArray(raw)) return [];
    const items = raw
        .map(v => cleanNameArg(v))
        .filter((v): v is string => Boolean(v));
    return dedupeStrings(items, maxLen);
}

function cleanRoadArrayArg(raw: unknown, maxLen = 6): string[] {
    if (!Array.isArray(raw)) return [];
    const items = raw
        .filter((v): v is string => typeof v === 'string')
        .map(v => cleanRoadToken(v))
        .filter(Boolean);
    return dedupeStrings(items, maxLen);
}

/**
 * 严格白名单清洗 Tool Calls（同时用于 LLM 返回值 & 前端 resume 回传的 pendingToolCalls）
 * 绝不信任任何经纬度/坐标/臆造指标字段！
 */
export function sanitizeToolCalls(rawCalls: unknown): {
    calls: LlmToolCall[];
    strippedForbiddenFields: string[];
} {
    if (!Array.isArray(rawCalls) || rawCalls.length === 0) {
        return { calls: [], strippedForbiddenFields: [] };
    }

    const forbiddenSet = new Set<string>();
    const calls: LlmToolCall[] = [];

    for (let i = 0; i < rawCalls.length && calls.length < 6; i++) {
        const item = rawCalls[i] as Record<string, any>;
        if (!item || typeof item !== 'object') continue;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        if (!ALLOWED_TOOL_NAMES.has(name)) continue;

        const rawArgs =
            item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
                ? (item.arguments as Record<string, any>)
                : {};
        collectForbiddenKeys(rawArgs, `${name}`, forbiddenSet);

        const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `call_${i}`;
        let cleanArgs: Record<string, any> = {};

        if (name === 'get_current_route' || name === 'reset_route') {
            cleanArgs = {};
        } else if (name === 'update_endpoint') {
            const role = rawArgs.role === 'start' || rawArgs.role === 'end' ? rawArgs.role : null;
            const placeName = cleanNameArg(rawArgs.place_name);
            if (!role || !placeName) continue;
            cleanArgs = { role, place_name: placeName };
        } else if (name === 'edit_targets') {
            const op =
                rawArgs.op === 'add' ||
                rawArgs.op === 'insert_before' ||
                rawArgs.op === 'remove' ||
                rawArgs.op === 'replace'
                    ? rawArgs.op
                    : null;
            const placeNames = cleanNameArrayArg(rawArgs.place_names, 8);
            const anchorName = cleanNameArg(rawArgs.anchor_name);
            if (!op || placeNames.length === 0) continue;
            cleanArgs = {
                op,
                place_names: placeNames,
                ...(anchorName ? { anchor_name: anchorName } : {}),
            };
        } else if (name === 'update_flight_params') {
            const h = parseFiniteInRange(rawArgs.cruise_height, 20, 4500);
            const s = parseFiniteInRange(rawArgs.speed, 1, 21);
            const m = parseFiniteInRange(rawArgs.safety_margin, 10, 200);
            const hm = rawArgs.height_mode === 'RELATIVE' || rawArgs.height_mode === 'ASL' ? rawArgs.height_mode : undefined;
            const rth = typeof rawArgs.return_to_home === 'boolean' ? rawArgs.return_to_home : undefined;
            const awz = typeof rawArgs.avoid_warning_zones === 'boolean' ? rawArgs.avoid_warning_zones : undefined;
            const roads = Array.isArray(rawArgs.via_road_names) ? cleanRoadArrayArg(rawArgs.via_road_names, 6) : undefined;
            cleanArgs = {
                ...(h !== null ? { cruise_height: h } : {}),
                ...(hm ? { height_mode: hm } : {}),
                ...(s !== null ? { speed: s } : {}),
                ...(m !== null ? { safety_margin: m } : {}),
                ...(rth !== undefined ? { return_to_home: rth } : {}),
                ...(awz !== undefined ? { avoid_warning_zones: awz } : {}),
                ...(roads !== undefined ? { via_road_names: roads } : {}),
            };
            if (Object.keys(cleanArgs).length === 0) continue;
        } else if (name === 'plan_new_route') {
            const startName = cleanNameArg(rawArgs.start_name);
            const targetNames = cleanNameArrayArg(rawArgs.target_names, 8);
            const endName = cleanNameArg(rawArgs.end_name);
            const viaRoads = cleanRoadArrayArg(rawArgs.via_road_names, 6);
            const h = parseFiniteInRange(rawArgs.cruise_height, 20, 4500);
            const s = parseFiniteInRange(rawArgs.speed, 1, 21);
            const m = parseFiniteInRange(rawArgs.safety_margin, 10, 200);
            const hm = rawArgs.height_mode === 'RELATIVE' || rawArgs.height_mode === 'ASL' ? rawArgs.height_mode : undefined;
            const rth = typeof rawArgs.return_to_home === 'boolean' ? rawArgs.return_to_home : undefined;
            const awz = typeof rawArgs.avoid_warning_zones === 'boolean' ? rawArgs.avoid_warning_zones : undefined;
            cleanArgs = {
                ...(startName ? { start_name: startName } : {}),
                ...(targetNames.length ? { target_names: targetNames } : {}),
                ...(endName ? { end_name: endName } : {}),
                ...(viaRoads.length ? { via_road_names: viaRoads } : {}),
                ...(rth !== undefined ? { return_to_home: rth } : {}),
                ...(awz !== undefined ? { avoid_warning_zones: awz } : {}),
                ...(h !== null ? { cruise_height: h } : {}),
                ...(hm ? { height_mode: hm } : {}),
                ...(s !== null ? { speed: s } : {}),
                ...(m !== null ? { safety_margin: m } : {}),
            };
        } else if (name === 'update_waypoint_actions') {
            const ops = sanitizeActionOps(rawArgs.ops);
            if (ops.length === 0) continue;
            cleanArgs = { ops };
        }

        calls.push({ id, name, arguments: cleanArgs });
    }

    return {
        calls,
        strippedForbiddenFields: Array.from(forbiddenSet),
    };
}
