import {
    BadRequestException,
    Injectable,
    Logger,
    ServiceUnavailableException,
} from '@nestjs/common';
import { useAgentLlm } from '../common/llm/use-agent-llm';
import { ConfirmPlaceSelectionDto, RouteChatContextDto, RouteChatDto } from './dto/route-chat.dto';
import { haversineDistanceM } from './planner/geo-math';
import {
    WaypointAction,
    WaypointActionType,
    formatWaypointActionsSummary,
    mergeWaypointActions,
    normalizeAircraftHeadingDeg,
    sanitizeWaypointActions,
} from './planner/waypoint-actions';
import { RoutePlannerService } from './route-planner.service';

export type ChatStatus = 'need_info' | 'need_disambiguation' | 'planned' | 'chat' | 'error';
export type IntentSource = 'llm' | 'rule-fallback';

export interface ActionOpIntent {
    scope: 'target' | 'all_targets' | 'end' | 'all' | 'clear';
    targetName?: string | null;
    clearMode?: 'all' | WaypointActionType;
    actions: WaypointAction[];
}

export interface ParsedRouteIntent {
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
    actionHint: 'plan' | 'clarify' | 'reset' | 'chat';
    chatReply: string | null;
    missingFields: string[];
}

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

export interface RouteChatResponse {
    status: ChatStatus;
    reply: string;
    intentSource: IntentSource;
    parsedIntent: ParsedRouteIntent;
    questions: ChatQuestion[];
    ambiguities: ChatAmbiguity[];
    resolvedPlaces: ResolvedPlaces;
    warnings: string[];
    routeResult?: any;
    errorCode?: string;
    action?: 'reset';
    strippedForbiddenFields?: string[];
    unmatchedPlaces?: UnmatchedPlaceEntry[];
}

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

const ALLOWED_MISSING_FIELDS = new Set(['dock', 'target', 'to', 'cruiseHeight', 'speed', 'safetyMargin']);

const ROAD_SUFFIX_RE = /(?:大街|大道|主干道|快速路|高速|高架|环路|公路|路|街|巷|桥)$/;

const PLACEHOLDER_PLACE_RE =
    /^(?:地图|地图点\s*\d*|地图选点|地图点选|地图坐标|地图标记|已选坐标|已选位置|当前位置|当前机巢|当前起点|当前终点|起点|终点|机巢|起飞点|降落点|目标点|目标终点|自定义机巢|自定义点|自定义起点|自定义终点|自定义位置|巡检点\s*\d*|目标\s*\d*|选点\s*\d*|未知地点|未命名|null|undefined)$/i;

const COORD_TEXT_RE = /^-?\d+(?:\.\d+)?\s*[,，\s]\s*-?\d+(?:\.\d+)?$/;

/**
 * 判断地点名称是否为前端地图点选/上下文占位符（禁止送入 LLM 充当地名或拿去 PostGIS 查库）
 */
export function isPlaceholderPlaceName(raw?: string | null): boolean {
    if (!raw || typeof raw !== 'string') return true;
    const clean = raw.replace(/^[“"'「『（(【\[]+|[”"'」』）)】\]，,。；;：:\s]+$/g, '').trim();
    if (!clean) return true;
    if (PLACEHOLDER_PLACE_RE.test(clean)) return true;
    if (COORD_TEXT_RE.test(clean)) return true;
    return false;
}

const DEFAULT_CHAT_REPLY =
    '我是你的航线小熊助手～一句话就能帮你：① 从起降点规划避障航线（支持沿主干道贴路飞行）；② 随时修改高度、速度、安全余量或增删巡检点；③ 校验通过后导出 DJI Matrice 4TD KMZ 文件。直接告诉我“从哪到哪、飞多高”就行！';

const CHITCHAT_SIGNAL_RE =
    /(?:你是谁|你叫什么|你能干嘛|你能帮我|你能伴我|能做什么|有什么功能|你会什么|怎么用|使用说明|怎么规划|如何使用|你好|您好|哈喽|在吗|早上好|下午好|晚上好|谢谢|多谢|感谢|辛苦了|好棒|厉害|真聪明|拜拜|再见)/;

const SUSPICIOUS_COORD_RE = /-?\d{2,3}\.\d{3,}/;

const LLM_SYSTEM_PROMPT = `你是无人机航线规划系统的意图解析器（适配 DJI Matrice 4TD 机巢无人机），人设是友善简洁的“航线小熊助手”。
你的唯一职责是将用户的自然语言指令解析为严格的 JSON 结构化意图对象。

【安全与解析铁律 - 绝对遵守】
1. 严禁输出任何经纬度、坐标数字、坐标数组、geom、waypoints、path。
2. 严禁编造里程、耗时、航点数、电量等数值。
3. 若上下文显示用户已在地图选定坐标（如 hasDock=true 且 dockName=null），不要将“地图/地图点/地图选点/当前机巢/起点/终点”等占位词输出到 dockName/targetNames/toName，保持为 null/[] 即可；仅当用户最新指令明确说出新的真实地名时才填写。
4. 若用户最新指令明确说了“从 A 起飞/出发 … 到/去 B”，即使上下文已有默认机巢/终点，也必须将 A 填入 dockName、将 B 填入 targetNames（或单程模式填入 toName）。
5. 若用户说“去 A 之前先去 B”或“在 A 前面加上 B”，必须保留当前上下文其他航点并把 B 插在 A 前面放入 targetNames。
6. 只有用户明确说“沿着/沿/顺着/贴着 XX 路”时才填入 viaRoadNames；若说“先去/再去/去/飞到 长风街”这类出行目标，优先放入 targetNames 而非 viaRoadNames。
7. 若用户只是打招呼、问你是谁、问你能干嘛/怎么用、致谢或轻松闲聊（不含任何航线规划/修改指令），设 "actionHint": "chat" 并在 "chatReply" 中用 1~2 句友善中文简短回复（≤120字，严禁出现坐标、里程或虚构航线数字）；否则 "chatReply" 为 null。
8. 航点动作概念边界（务必分清）：
   - rotateYaw = 机身水平方位/偏航角（仅当用户提及方位或偏航角时填写，北=0，东=90，南=180，西=-90）；
   - gimbalPitch = 相机镜头上下俯仰角（-90=正下/俯拍，-45=斜拍，0=正前/水平平视/朝前拍）；
   - hover = 原地悬停秒数（1~600）；
   - takePhoto = 拍照（若用户表达了“俯拍/斜拍/平拍/朝前拍/拍照”等拍摄语义，应同时包含 takePhoto）。
   - 用户说“不要俯拍/朝前拍/改成平视”等只改镜头角度的指令时，应只修改 gimbalPitch=0（不要误改 rotateYaw）；说“不要/取消某动作”时只用 clear 移除对应 clearMode，不要顺手改其他已有动作。
9. 只能输出以下白名单字段的纯 JSON 对象，不要附加解释或 Markdown：
{
  "dockName": string | null,        // 起飞/降落机巢名称（如"迎泽公园"），未提及为 null
  "targetNames": string[],          // 巡检目标地点名称数组（如["太原站","五一广场"]），未提及为 []
  "toName": string | null,          // 仅当用户明确要求单程不返航或“从A到B”直飞终点时填写，否则为 null
  "viaRoadNames": string[],         // 沿途飞行的道路名称数组（如["迎泽大街"]），未提及为 []
  "returnToHome": boolean | null,   // 是否闭环返航机巢；说返航/闭环/往返/巡检一圈为 true，说不返航/单程为 false，未提及为 null
  "avoidWarningZones": boolean | null, // 是否避开/绕过警示区；说避开/绕过/绕开警示区为 true，说允许穿过/不避开警示区为 false，未提及为 null
  "cruiseHeight": number | null,    // 飞行高度数值（米，20~4500），未提及为 null
  "heightMode": "RELATIVE" | "ASL" | null, // 提到海拔/ASL 为 "ASL"，提到相对/离地为 "RELATIVE"，未提及为 null
  "speed": number | null,           // 飞行速度（m/s，1~21），未提及为 null
  "safetyMargin": number | null,    // 安全余量/避障距离（米，10~200），未提及为 null
  "actionOps": [                    // 仅当用户提到航点动作（航向角/云台俯仰/悬停/拍照/清空动作）时填写，否则为 []；严禁输出坐标或航点编号！
    {
      "scope": "target" | "all_targets" | "end" | "all" | "clear", // target=指定地名, all_targets=所有巡检点, end=终点, all=所有航点(不含起飞), clear=清空动作
      "targetName": string | null,  // scope为target或按地名clear时填地名，其余为null
      "clearMode": "all" | "takePhoto" | "hover" | "gimbalPitch" | "rotateYaw" | null, // 仅clear时填写，默认"all"
      "actions": [                  // 支持的动作：rotateYaw(航向deg,-180~180,北0东90南180西-90) / gimbalPitch(俯仰deg,-90~30) / hover(秒,1~600) / takePhoto
        { "type": "rotateYaw", "headingDeg": -90 },
        { "type": "gimbalPitch", "pitchDeg": -90 },
        { "type": "hover", "hoverTimeSec": 10 },
        { "type": "takePhoto" }
      ]
    }
  ],
  "actionHint": "plan" | "clarify" | "reset" | "chat", // 清空重置为 "reset"，打招呼/问答/闲聊为 "chat"，其余规划/补充参数为 "plan"
  "chatReply": string | null,       // 仅 actionHint="chat" 时填写简短友善回复（严禁含坐标/数字指标），其余为 null
  "missingFields": string[]         // 认为用户未明确提供的字段名（如 ["target","cruiseHeight","speed"]）
}`;

function createEmptyIntent(): ParsedRouteIntent {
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

function stripOuterUnmatchedBrackets(text: string): string {
    let s = text;
    const pairs: Array<[string, string]> = [
        ['(', ')'],
        ['（', '）'],
    ];
    let changed = true;
    while (changed && s.length >= 2) {
        changed = false;
        for (const [open, close] of pairs) {
            if (s.startsWith(open) && s.endsWith(close)) {
                let depth = 0;
                let wrapsWhole = true;
                for (let i = 0; i < s.length - 1; i++) {
                    if (s[i] === open) depth++;
                    else if (s[i] === close) depth--;
                    if (depth === 0) {
                        wrapsWhole = false;
                        break;
                    }
                }
                if (wrapsWhole) {
                    s = s.slice(1, -1).trim();
                    changed = true;
                    break;
                }
            }
        }
    }
    while (s.startsWith('(') || s.startsWith('（')) {
        const ch = s[0];
        const close = ch === '(' ? ')' : '）';
        const openCount = s.split(ch).length - 1;
        const closeCount = s.split(close).length - 1;
        if (openCount > closeCount) s = s.slice(1).trim();
        else break;
    }
    while (s.endsWith(')') || s.endsWith('）')) {
        const ch = s[s.length - 1];
        const open = ch === ')' ? '(' : '（';
        const openCount = s.split(open).length - 1;
        const closeCount = s.split(ch).length - 1;
        if (closeCount > openCount) s = s.slice(0, -1).trim();
        else break;
    }
    return s;
}

function cleanPlaceToken(raw: string): string {
    const cleaned = (raw || '')
        .trim()
        .replace(/^(?:帮我|请|麻烦)?(?:规划|生成|设计|制定|创建)(?:一条|一个|一下)?/g, '')
        .replace(/^(?:从|由|在|去|到|至|飞往|飞向|飞到|到达|巡检|经过|经由|沿着|沿|顺着|贴着|并|且|并且|再|然后|以及|和|与|及|还有)/g, '')
        .replace(/的?(?:航线|路线|任务|方案|飞行计划)$/g, '')
        .replace(/(?:的?机巢|的?机场|的?起飞点|起飞|出发|返航|返回|回去|闭环|一圈|看看|拍一下|一下|附近|周边|这里|那里)$/g, '')
        .replace(/(?:并|且|并且|然后|接着|随后|最后|顺便|同时|再|以及|和|与|及)+$/g, '')
        .replace(/^[“"'「『，,。；;：:\s]+|[”"'」』，,。；;：:\s]+$/g, '')
        .trim();
    return stripOuterUnmatchedBrackets(cleaned).trim().slice(0, 40);
}

function cleanRoadToken(raw: string): string {
    return (raw || '')
        .trim()
        .replace(/^(?:沿着|沿|顺着|贴着|走|经由|经过|并|再|然后|以及|和|与|及)/g, '')
        .replace(/^[“"'「『（(]+|[”"'」』）)，,。；;：:\s]+$/g, '')
        .trim()
        .slice(0, 40);
}

function dedupeStrings(items: string[], maxLen: number): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
        const clean = item.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
        if (out.length >= maxLen) break;
    }
    return out;
}

function parseFiniteInRange(val: unknown, min: number, max: number): number | null {
    if (val === null || val === undefined || val === '') return null;
    const n = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(n)) return null;
    if (n < min || n > max) return null;
    return Number(n.toFixed(1));
}

function hasForbiddenKeysDeep(obj: unknown, prefix = '', found: Set<string> = new Set()): Set<string> {
    if (!obj || typeof obj !== 'object') return found;
    if (Array.isArray(obj)) {
        obj.forEach((item, idx) => hasForbiddenKeysDeep(item, `${prefix}[${idx}]`, found));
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
            hasForbiddenKeysDeep(val, path, found);
        }
    }
    return found;
}

/**
 * 严格白名单清洗 LLM 返回 JSON，强制检测并剥离任何经纬度/坐标/臆造指标字段
 */
export function sanitizeLlmIntent(rawObj: unknown): {
    intent: ParsedRouteIntent;
    strippedForbiddenFields: string[];
    hasAnySignal: boolean;
} {
    if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
        throw new Error('LLM 返回结果不是合法 JSON 对象');
    }

    const forbidden = Array.from(hasForbiddenKeysDeep(rawObj));
    const src = rawObj as Record<string, unknown>;
    const intent = createEmptyIntent();

    if (typeof src.dockName === 'string' && src.dockName.trim()) {
        const cleanedDock = cleanPlaceToken(src.dockName);
        intent.dockName = cleanedDock && !isPlaceholderPlaceName(cleanedDock) ? cleanedDock : null;
    }

    if (Array.isArray(src.targetNames)) {
        intent.targetNames = dedupeStrings(
            src.targetNames
                .filter((x): x is string => typeof x === 'string')
                .map(x => cleanPlaceToken(x))
                .filter(x => Boolean(x) && !isPlaceholderPlaceName(x)),
            8,
        );
    }

    if (typeof src.toName === 'string' && src.toName.trim()) {
        const cleanedTo = cleanPlaceToken(src.toName);
        intent.toName = cleanedTo && !isPlaceholderPlaceName(cleanedTo) ? cleanedTo : null;
    }

    if (Array.isArray(src.viaRoadNames)) {
        intent.viaRoadNames = dedupeStrings(
            src.viaRoadNames
                .filter((x): x is string => typeof x === 'string')
                .map(x => cleanRoadToken(x))
                .filter(Boolean),
            6,
        );
    }

    if (typeof src.returnToHome === 'boolean') {
        intent.returnToHome = src.returnToHome;
    }

    if (typeof src.avoidWarningZones === 'boolean') {
        intent.avoidWarningZones = src.avoidWarningZones;
    }

    intent.cruiseHeight = parseFiniteInRange(src.cruiseHeight, 20, 4500);
    if (src.heightMode === 'RELATIVE' || src.heightMode === 'ASL') {
        intent.heightMode = src.heightMode;
    }
    intent.speed = parseFiniteInRange(src.speed, 1, 21);
    intent.safetyMargin = parseFiniteInRange(src.safetyMargin, 10, 200);
    intent.actionOps = sanitizeActionOps(src.actionOps);

    if (
        src.actionHint === 'plan' ||
        src.actionHint === 'clarify' ||
        src.actionHint === 'reset' ||
        src.actionHint === 'chat'
    ) {
        intent.actionHint = src.actionHint;
    }

    if (intent.actionHint === 'chat' && typeof src.chatReply === 'string') {
        const cleanReply = src.chatReply.trim().slice(0, 180);
        // 安全护栏：闲聊回复禁止夹带疑似经纬度数字
        intent.chatReply =
            cleanReply && !SUSPICIOUS_COORD_RE.test(cleanReply) ? cleanReply : DEFAULT_CHAT_REPLY;
    }

    if (Array.isArray(src.missingFields)) {
        intent.missingFields = dedupeStrings(
            src.missingFields
                .filter((x): x is string => typeof x === 'string' && ALLOWED_MISSING_FIELDS.has(x)),
            6,
        );
    }

    const hasAnySignal = Boolean(
        intent.dockName ||
            intent.targetNames.length > 0 ||
            intent.toName ||
            intent.viaRoadNames.length > 0 ||
            intent.returnToHome !== null ||
            intent.avoidWarningZones !== null ||
            intent.cruiseHeight !== null ||
            intent.heightMode !== null ||
            intent.speed !== null ||
            intent.safetyMargin !== null ||
            intent.actionOps.length > 0 ||
            intent.actionHint === 'reset' ||
            intent.actionHint === 'chat',
    );

    return {
        intent,
        strippedForbiddenFields: forbidden,
        hasAnySignal,
    };
}

const ALLOWED_ACTION_SCOPES = new Set(['target', 'all_targets', 'end', 'all', 'clear']);
const ALLOWED_CLEAR_MODES = new Set(['all', 'takePhoto', 'hover', 'gimbalPitch', 'rotateYaw']);

export function sanitizeActionOps(raw: unknown): ActionOpIntent[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: ActionOpIntent[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const scope = typeof obj.scope === 'string' && ALLOWED_ACTION_SCOPES.has(obj.scope)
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

const CARDINAL_HEADING_MAP: ReadonlyArray<[RegExp, number]> = [
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?东北)/, 45],
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?东南)/, 135],
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?西南)/, -135],
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?西北)/, -45],
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?北)/, 0],
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?东)/, 90],
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?南)/, 180],
    [/(?:朝|向|面向|机头朝|机身朝)\s*(?:正?西)/, -90],
];

const ACTION_CLAUSE_STRIP_RE =
    /(?:并|且|并且|然后|再|同时|顺便)?(?:悬停\s*\d{1,3}(?:\.\d+)?\s*(?:s|秒)|(?:云台|镜头)(?:俯仰角?|角度|朝向)?\s*(?:向下|朝下|向上|朝上|俯|仰)?\s*-?\d{1,2}(?:\.\d+)?\s*(?:度|°)?|(?:云台|镜头)(?:垂直)?(?:向下|朝下|水平)|(?:无人机|机身|机头|航向角?|偏航角?)\s*(?:设为|调到|转到|朝|为|是|:|：)?\s*-?\d{1,3}(?:\.\d+)?\s*(?:度|°)|(?:朝|向|面向|机头朝|机身朝)\s*正?(?:东北|东南|西南|西北|北|东|南|西)|垂直俯拍|俯拍|斜拍(?:\s*\d{1,2}\s*(?:度|°))?|平拍|水平拍|拍(?:张|一张|个|下)?照|拍照|抓拍|拍摄)/gi;

function extractActionsFromText(text: string): WaypointAction[] {
    const actions: WaypointAction[] = [];

    // 1. 航向角（优先数值，其次方位词）
    const yawNumMatch = text.match(
        /(?:航向角?|机身朝向?|偏航角?|机头朝向?)\s*(?:设为|调到|转到|朝|为|是|:|：)?\s*(-?\d{1,3}(?:\.\d+)?)\s*(?:度|°)?/i,
    );
    if (yawNumMatch) {
        const val = Number(yawNumMatch[1]);
        if (Number.isFinite(val) && val >= -180 && val <= 360) {
            actions.push({ type: 'rotateYaw', headingDeg: normalizeAircraftHeadingDeg(val) });
        }
    } else {
        for (const [re, deg] of CARDINAL_HEADING_MAP) {
            if (re.test(text)) {
                actions.push({ type: 'rotateYaw', headingDeg: deg });
                break;
            }
        }
    }

    // 2. 云台俯仰（含预设快捷语义；避开“不要俯拍/别俯拍/取消俯拍/不用俯拍”等否定表达）
    const hasNegatedNadir = /(?:不要|别|不用|取消|去掉|删掉|停止|别再).{0,2}(?:垂直)?俯拍/.test(text);
    const gimbalNumMatch = text.match(
        /(?:云台|镜头)(?:俯仰角?|角度|朝向)?\s*(?:设为|调到|转到|到|为|是|:|：)?\s*(向下|朝下|俯|向上|朝上|仰)?\s*(-?\d{1,2}(?:\.\d+)?)\s*(?:度|°)/i,
    );
    if (gimbalNumMatch) {
        const dir = gimbalNumMatch[1] || '';
        let deg = Number(gimbalNumMatch[2]);
        if (Number.isFinite(deg)) {
            if (/(?:向下|朝下|俯)/.test(dir) && deg > 0) deg = -deg;
            actions.push({ type: 'gimbalPitch', pitchDeg: deg });
        }
    } else if (!hasNegatedNadir && /(?:垂直俯拍|俯拍|云台垂直向下|云台朝下|镜头朝下|镜头向下)/.test(text)) {
        actions.push({ type: 'gimbalPitch', pitchDeg: -90 });
    } else {
        const obliqueMatch = text.match(/斜拍\s*(\d{1,2})?\s*(?:度|°)?/);
        if (obliqueMatch) {
            const deg = obliqueMatch[1] ? -Math.abs(Number(obliqueMatch[1])) : -45;
            actions.push({ type: 'gimbalPitch', pitchDeg: deg });
        } else if (hasNegatedNadir || /(?:平拍|水平拍|朝前拍|往前拍|向前拍|平视|正前方拍|云台水平|镜头水平)/.test(text)) {
            actions.push({ type: 'gimbalPitch', pitchDeg: 0 });
        }
    }

    // 3. 悬停
    const hoverMatch = text.match(/悬停\s*(\d{1,3}(?:\.\d+)?)\s*(?:s|秒)/i);
    if (hoverMatch) {
        const sec = Number(hoverMatch[1]);
        if (Number.isFinite(sec) && sec >= 1 && sec <= 600) {
            actions.push({ type: 'hover', hoverTimeSec: sec });
        }
    }

    // 4. 拍照（俯拍/斜拍/平拍 默认附带拍照）
    if (/(?:拍照|拍张照|拍一张|拍下照|拍个照|抓拍|拍摄|垂直俯拍|俯拍|斜拍|平拍|水平拍)/.test(text)) {
        actions.push({ type: 'takePhoto' });
    }

    return sanitizeWaypointActions(actions);
}

/**
 * 确定性规则解析航点动作指令（零外网依赖）
 */
export function parseActionOpsByRules(message: string): ActionOpIntent[] {
    const text = (message || '').trim();
    if (!text) return [];

    // 0. 清空/取消动作指令
    const clearMatch = text.match(
        /(?:取消|清空|清除|去掉|删掉|删除)\s*(?:([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,20}?)的)?\s*(?:所有|全部)?\s*(?:航点)?\s*(拍照|悬停|云台|航向角?|动作)/,
    );
    if (clearMatch && !/(?:清空|重置|清除)(?:航线|路线|所有|全部)?$/.test(text)) {
        const rawTarget = clearMatch[1] ? cleanPlaceToken(clearMatch[1]) : '';
        const what = clearMatch[2] || '动作';
        const clearMode: ActionOpIntent['clearMode'] = what.includes('拍照')
            ? 'takePhoto'
            : what.includes('悬停')
              ? 'hover'
              : what.includes('云台')
                ? 'gimbalPitch'
                : what.includes('航向')
                  ? 'rotateYaw'
                  : 'all';
        const isValidTarget =
            rawTarget &&
            !isPlaceholderPlaceName(rawTarget) &&
            !/^(?:所有|全部|每个|各个|各|巡检点|航点|目标点|这|那)$/.test(rawTarget);
        return [
            {
                scope: 'clear',
                targetName: isValidTarget ? rawTarget : null,
                clearMode,
                actions: [],
            },
        ];
    }

    const actions = extractActionsFromText(text);
    if (actions.length === 0) return [];

    // 判断作用域
    if (/(?:所有|全部|每个|各个|各)\s*(?:中间)?\s*(?:巡检点|目标点|航点|点位|点)/.test(text)) {
        const scope = /所有航点|全部航点/.test(text) ? 'all' : 'all_targets';
        return [{ scope, targetName: null, actions }];
    }

    // 「到 XX 悬停/拍照/云台...」或「在 XX 悬停/拍照/云台...」（避免把“从A起飞去B”整段误吞）
    const targetActionMatch = text.match(
        /(?:到|在)\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24}?)\s*(?:时|处|上方|上空)?(?:[，,\s]*)(?:悬停|拍照|拍张|拍一|垂直俯拍|俯拍|斜拍|平拍|水平拍|云台|镜头|航向|机身|机头|朝正?(?:东北|东南|西南|西北|北|东|南|西))/,
    );
    if (targetActionMatch) {
        const candidate = cleanPlaceToken(targetActionMatch[1]);
        if (candidate === '终点') {
            return [{ scope: 'end', targetName: null, actions }];
        }
        if (
            candidate &&
            !isPlaceholderPlaceName(candidate) &&
            !/^(?:每个|所有|全部|各个|这个|当前|起飞|出发)$/.test(candidate)
        ) {
            return [{ scope: 'target', targetName: candidate, actions }];
        }
    }

    if (/终点/.test(text)) {
        return [{ scope: 'end', targetName: null, actions }];
    }

    // 默认作用域为巡检点（点对点无中间巡检点时由挂载器自动落到终点）
    return [{ scope: 'all_targets', targetName: null, actions }];
}

/**
 * 确定性规则兜底解析（零外网依赖，LLM 超时/不可用/输出非法 JSON 时启用）
 */
export function parseRouteIntentByRules(message: string): ParsedRouteIntent {
    const text = (message || '').trim();
    const intent = createEmptyIntent();
    if (!text) return intent;

    // 0. 重置意图
    if (/^(?:清空|重置|重新规划|重新开始|清除航线)(?:吧|一下|所有|全部)?[。！!]*$/.test(text)) {
        intent.actionHint = 'reset';
        return intent;
    }

    // 0a. 提前抽取航点动作指令
    intent.actionOps = parseActionOpsByRules(text);

    // 0b. 轻量闲聊 / 身份问答 / 使用引导（不含航线参数与起终点/动作指令）
    if (
        intent.actionOps.length === 0 &&
        CHITCHAT_SIGNAL_RE.test(text) &&
        !/(?:起飞|出发|飞往|飞向|飞到|巡检|终点|绕开|避开|拍照|悬停|云台|航向|俯拍|斜拍|\d+\s*(?:m|米|m\/s))/i.test(text)
    ) {
        intent.actionHint = 'chat';
        if (/(?:谢谢|多谢|感谢|辛苦了)/.test(text)) {
            intent.chatReply = '不客气呀～随时可以让我帮你改高度、速度、加巡检点或重新规划航线！';
        } else if (/(?:拜拜|再见)/.test(text)) {
            intent.chatReply = '拜拜～需要规划航线的时候随时喊我！';
        } else if (/(?:好棒|厉害|真聪明)/.test(text)) {
            intent.chatReply = '嘿嘿，谢谢夸奖！我会继续帮你把航线算得又稳又准～';
        } else if (/(?:你好|您好|哈喽|在吗|早上好|下午好|晚上好)/.test(text) && text.length <= 12) {
            intent.chatReply = '嗨～我在呢！我是航线小熊助手，直接说“从哪到哪、飞多高”就能帮你规划航线啦。';
        } else {
            intent.chatReply = DEFAULT_CHAT_REPLY;
        }
        return intent;
    }

    // 1. 返航 / 闭环模式
    if (/(?:不返航|单程|单向|不用返航|不用返回|不回去|不闭环|无需返航)/.test(text)) {
        intent.returnToHome = false;
    } else if (/(?:返航|闭环|往返|绕一圈|巡检一圈|回到?机巢|回到?起飞点|回到?起点|返回)/.test(text)) {
        intent.returnToHome = true;
    }

    // 1b. 警示区绕行意图
    if (/(?:不避开|无需避开|允许穿过|可以穿过|不绕开|不绕过).{0,4}警示区/.test(text)) {
        intent.avoidWarningZones = false;
    } else if (/(?:避开|绕过|绕开|避让|躲开|不要穿|别穿|远离).{0,4}警示区/.test(text)) {
        intent.avoidWarningZones = true;
    }

    // 2. 高度模式
    if (/(?:海拔|ASL|绝对高度)/i.test(text)) {
        intent.heightMode = 'ASL';
    } else if (/(?:相对高度|相对起飞点|离地|RELATIVE)/i.test(text)) {
        intent.heightMode = 'RELATIVE';
    }

    // 3. 安全余量（先提取，避免“安全余量30米”被误抓为飞行高度）
    const marginMatch = text.match(/(?:安全余量|安全距离|避障距离|安全净距|净距|余量)\s*(?:设为|为|是|:|：)?\s*(\d{2,3})\s*(?:m|米)?/i);
    if (marginMatch) {
        intent.safetyMargin = parseFiniteInRange(marginMatch[1], 10, 200);
    }

    // 4. 巡航速度（兼容误敲的“10m、s”）
    const speedMatch =
        text.match(/(?:巡航速度|飞行速度|航速|飞速|速度)\s*(?:设为|为|是|:|：)?\s*(\d{1,2}(?:\.\d+)?)\s*(?:m[\/、]s|米每秒|米\/秒)?/i) ||
        text.match(/(\d{1,2}(?:\.\d+)?)\s*(?:m[\/、]s|米每秒|米\/秒)/i);
    if (speedMatch) {
        intent.speed = parseFiniteInRange(speedMatch[1], 1, 21);
    }

    // 5. 飞行高度（剥离已匹配的安全余量与速度片段，防止数字串扰）
    const heightText = text
        .replace(/(?:安全余量|安全距离|避障距离|安全净距|净距|余量)\s*(?:设为|为|是|:|：)?\s*\d{2,3}\s*(?:m|米)?/gi, ' ')
        .replace(/(?:巡航速度|飞行速度|航速|飞速|速度)\s*(?:设为|为|是|:|：)?\s*\d{1,2}(?:\.\d+)?\s*(?:m[\/、]s|米每秒|米\/秒)?/gi, ' ')
        .replace(/\d{1,2}(?:\.\d+)?\s*(?:m[\/、]s|米每秒|米\/秒)/gi, ' ');
    const heightMatch =
        heightText.match(/(?:巡航高度|飞行高度|相对高度|绝对高度|海拔|高度|飞高|飞到高|高)\s*(?:设为|为|是|:|：)?\s*(\d{2,4})\s*(?:m|米)?/i) ||
        heightText.match(/(\d{2,4})\s*(?:m|米)(?!\/|每秒|\/秒)/i);
    if (heightMatch) {
        intent.cruiseHeight = parseFiniteInRange(heightMatch[1], 20, 4500);
    }

    // 6. 沿途道路
    const roadMatches: string[] = [];
    const roadClauseRe = /(?:沿着|沿|顺着|贴着|走)\s*([\u4e00-\u9fa5A-Za-z0-9、和与及\s]{2,40}?(?:大街|大道|主干道|快速路|高速|高架|环路|公路|路|街|巷|桥))/g;
    let rm: RegExpExecArray | null;
    while ((rm = roadClauseRe.exec(text)) !== null) {
        const parts = rm[1].split(/[、,，和与及\s]+/).map(cleanRoadToken).filter(p => p.length >= 2 && ROAD_SUFFIX_RE.test(p));
        roadMatches.push(...parts);
    }
    intent.viaRoadNames = dedupeStrings(roadMatches, 6);

    // 7. 去掉参数短语和沿途道路短语后的主干，便于抽取起降机巢与巡检目标
    const coreText = text
        .replace(/(?:并|且|并且|然后|再|顺便)?(?:安全余量|安全距离|避障距离|安全净距|净距|余量)\s*(?:设为|为|是|:|：)?\s*\d{2,3}\s*(?:m|米)?/gi, ' ')
        .replace(/(?:并|且|并且|然后|再|顺便)?(?:巡航速度|飞行速度|航速|飞速|速度)\s*(?:设为|为|是|:|：)?\s*\d{1,2}(?:\.\d+)?\s*(?:m[\/、]s|米每秒|米\/秒)?/gi, ' ')
        .replace(/\d{1,2}(?:\.\d+)?\s*(?:m[\/、]s|米每秒|米\/秒)/gi, ' ')
        .replace(/(?:并|且|并且|然后|再|顺便)?(?:巡航高度|飞行高度|相对高度|绝对高度|海拔|高度|飞高)\s*(?:设为|为|是|:|：)?\s*\d{2,4}\s*(?:m|米)?/gi, ' ')
        .replace(/\d{2,4}\s*(?:m|米)(?!\/|每秒|\/秒)/gi, ' ')
        .replace(/(?:并|且|并且|然后|再|顺便)?(?:沿着|沿|顺着|贴着)\s*[\u4e00-\u9fa5A-Za-z0-9、和与及]{2,30}?(?:大街|大道|主干道|快速路|高速|高架|环路|公路|路|街|巷|桥)/g, ' ')
        .replace(/(?:并|且|并且|然后|最后)?(?:飞回去|飞回|返航|返回|回去|闭环|不返航|单程|往返|巡检一圈|绕一圈|回到?机巢|回到?起飞点|回到?起点)/g, ' ')
        .replace(ACTION_CLAUSE_STRIP_RE, ' ')
        .replace(/[，,。；;！!]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    // 7a. 抽取机巢（兼容带“从/由/在”与无“从”字的“X到Y”表达）
    const majorRoadRe = /(?:大街|大道|主干道|快速路|高速|高架|环路|公路)$/;
    const xToYMatch = coreText.match(
        /(?:(?:帮我|请|麻烦)?(?:规划|生成|设计|制定|创建)(?:一条|一个|一下)?|从|由)?\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24}?)\s*(?:机巢|机场|起飞点)?\s*(?:飞到|飞往|飞向|到|至)\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()、和与及]{2,36})/,
    );
    const dockMatch =
        coreText.match(/(?:从|由|在)\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,28}?)\s*(?:机巢|机场|起飞点)?\s*(?:起飞|出发|出发去|飞往|飞向|飞到|巡检)/) ||
        coreText.match(/机巢\s*(?:设为|选择|是|为|:|：)?\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24})/) ||
        (xToYMatch ? xToYMatch : null);
    if (dockMatch) {
        const candidate = cleanPlaceToken(dockMatch[1]);
        if (
            candidate &&
            !isPlaceholderPlaceName(candidate) &&
            !intent.viaRoadNames.includes(candidate) &&
            !majorRoadRe.test(candidate)
        ) {
            intent.dockName = candidate;
        }
    }

    // 7b. 抽取巡检目标 / 终点
    const splitTargets = (segment: string): string[] => {
        return segment
            .split(/[、,，;；\s]|(?:和|与|及|再|然后|以及|经过|经由|并去|并到|再去|再到|顺便去|并巡检)/)
            .map(s => cleanPlaceToken(s))
            .filter(
                s =>
                    s.length >= 2 &&
                    !isPlaceholderPlaceName(s) &&
                    !intent.viaRoadNames.includes(s) &&
                    !majorRoadRe.test(s) &&
                    !/^(?:\d+(?:m|米|m\/s)?|相对高度|绝对高度|海拔|高度|速度|余量|默认|确认|以上|参数|机巢|巡检|目标|路线|航线|方案|任务|起飞)$/i.test(
                        s,
                    ),
            );
    };

    const collectedTargets: string[] = [];

    const inspectMatch = coreText.match(/(?:巡检目标|巡检点|途径|途经|巡检|飞去|去往|去)\s*(?:为|是|:|：)?\s*([^\s].*)$/);
    if (inspectMatch) {
        const rawSeg = inspectMatch[1].replace(/(?:起点|机巢|高度|速度|余量|飞回|飞行|的?(?:航线|路线|任务|方案)).*$/g, '');
        collectedTargets.push(...splitTargets(rawSeg));
    }

    const toMatch = coreText.match(/(?:终点|飞往|飞向|飞到|到达|直飞|到|至)\s*(?:为|是|:|：)?\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()、和与及\s]{2,40})/);
    if (toMatch) {
        const rawSeg = toMatch[1].replace(/(?:起飞|出发|高度|速度|余量|飞行|的?(?:航线|路线|任务|方案)).*$/g, '');
        const items = splitTargets(rawSeg);
        if (intent.returnToHome === false && items.length > 0) {
            intent.toName = items[items.length - 1];
            collectedTargets.push(...items.slice(0, -1));
        } else {
            collectedTargets.push(...items);
        }
    }

    // 去除与机巢完全重名且出现在最前面的误提取
    intent.targetNames = dedupeStrings(
        collectedTargets.filter(name => !intent.dockName || name !== intent.dockName),
        8,
    );

    if (intent.returnToHome === false && !intent.toName && intent.targetNames.length > 0) {
        intent.toName = intent.targetNames.pop() || null;
    }

    return intent;
}

function mergeIntents(base: ParsedRouteIntent, override: ParsedRouteIntent): ParsedRouteIntent {
    return {
        dockName: override.dockName ?? base.dockName,
        targetNames: override.targetNames.length > 0 ? override.targetNames : base.targetNames,
        toName: override.toName ?? (override.returnToHome === true ? null : base.toName),
        viaRoadNames: override.viaRoadNames.length > 0 ? override.viaRoadNames : base.viaRoadNames,
        returnToHome: override.returnToHome !== null ? override.returnToHome : base.returnToHome,
        avoidWarningZones:
            override.avoidWarningZones !== null ? override.avoidWarningZones : base.avoidWarningZones,
        cruiseHeight: override.cruiseHeight !== null ? override.cruiseHeight : base.cruiseHeight,
        heightMode: override.heightMode ?? base.heightMode,
        speed: override.speed !== null ? override.speed : base.speed,
        safetyMargin: override.safetyMargin !== null ? override.safetyMargin : base.safetyMargin,
        actionOps: override.actionOps.length > 0 ? override.actionOps : base.actionOps,
        actionHint: override.actionHint,
        chatReply: override.chatReply ?? null,
        missingFields: override.missingFields,
    };
}

function formatDistance(distanceM: number): string {
    if (!Number.isFinite(distanceM) || distanceM < 0) return '0 m';
    if (distanceM >= 1000) return `${(distanceM / 1000).toFixed(2)} km`;
    return `${Math.round(distanceM)} m`;
}

function formatDuration(totalSec: number): string {
    const sec = Math.max(0, Math.round(totalSec || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m <= 0) return `${s}秒`;
    return s > 0 ? `${m}分${s}秒` : `${m}分钟`;
}

/**
 * 归一化地名比对键（纯确定性：去【标签】、括号/分隔符/空白，中学校->中，学校->空）
 */
export function normalizePlaceKey(raw: string): string {
    return String(raw || '')
        .replace(/【[^】]*】/g, '')
        .toLowerCase()
        .replace(/[（）()\[\]{}·•\-—–_、,，.。:：;；/\\\s'"]+/g, '')
        .replace(/中学校/g, '中')
        .replace(/中学/g, '中')
        .replace(/学校/g, '')
        .trim();
}

function stripAdminPrefix(norm: string): string {
    return norm.replace(/^(?:山西省太原市|山西省|太原市|太原)/, '');
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
    let i = 0;
    for (let j = 0; j < haystack.length && i < needle.length; j++) {
        if (needle[i] === haystack[j]) i++;
    }
    return i === needle.length;
}

/**
 * 轻量归一化模糊兜底匹配（仅在严格 ILIKE 返回 0 条时调用；绝不编造坐标，只筛选真实 DB 行）
 */
export function fuzzyMatchPlaces<T extends { name: string; aliases?: string[] }>(query: string, allRows: T[]): T[] {
    const normQ = normalizePlaceKey(query);
    if (!normQ || normQ.length < 2) return [];
    const strippedQ = stripAdminPrefix(normQ);

    const scored: Array<{ row: T; score: number; lenDiff: number }> = [];

    for (const row of allRows) {
        const texts = [String(row.name || '')];
        if (Array.isArray(row.aliases)) {
            for (const a of row.aliases) {
                if (typeof a === 'string' && a.trim()) texts.push(a);
            }
        }

        let bestScore = 0;
        let bestDiff = Infinity;

        for (const t of texts) {
            const normC = normalizePlaceKey(t);
            if (!normC) continue;
            const strippedC = stripAdminPrefix(normC);
            const diff = Math.abs(normC.length - normQ.length);

            let score = 0;
            if (normC === normQ) {
                score = 100;
            } else if (strippedQ.length >= 2 && strippedC === strippedQ) {
                score = 92;
            } else if (normC.includes(normQ)) {
                score = 84;
            } else if (strippedQ.length >= 2 && strippedC.includes(strippedQ)) {
                score = 80;
            } else if (
                strippedC.length >= 2 &&
                normC.length >= 3 &&
                normQ.includes(normC) &&
                normC.length / normQ.length >= 0.55
            ) {
                score = 74;
            } else if (
                strippedC.length >= 2 &&
                strippedQ.includes(strippedC) &&
                strippedC.length / strippedQ.length >= 0.55
            ) {
                score = 70;
            } else if (
                strippedC.length >= 2 &&
                normQ.length >= 2 &&
                isOrderedSubsequence(normQ, normC) &&
                (normQ.length >= 4 || normQ.length / normC.length >= 0.45)
            ) {
                score = 62;
            } else if (
                strippedC.length >= 2 &&
                strippedQ.length >= 2 &&
                isOrderedSubsequence(strippedQ, strippedC) &&
                (strippedQ.length >= 4 || strippedQ.length / strippedC.length >= 0.45)
            ) {
                score = 58;
            }

            if (score > bestScore || (score === bestScore && score > 0 && diff < bestDiff)) {
                bestScore = score;
                bestDiff = diff;
            }
        }

        if (bestScore > 0) {
            scored.push({ row, score: bestScore, lenDiff: bestDiff });
        }
    }

    if (scored.length === 0) return [];
    scored.sort((a, b) => b.score - a.score || a.lenDiff - b.lenDiff);

    const topScore = scored[0].score;
    // 归一化完全相等 / 去前缀完全相等时，只保留最高精确档，避免无关包含项干扰
    if (topScore >= 92) {
        return scored.filter(s => s.score >= 92).map(s => s.row);
    }
    // 包含匹配或高分档命中时，不混入低分弱子序列
    if (topScore >= 70) {
        return scored.filter(s => s.score >= topScore - 4 && s.score >= 70).map(s => s.row);
    }
    return scored.filter(s => s.score >= topScore).slice(0, 8).map(s => s.row);
}

function getPlaceDedupeRank(row: { type?: string; source?: string; aliases?: any[]; id?: any }): [number, number, number, number] {
    const typeRank = row.type === 'takeoff' ? 0 : 1;
    const src = String(row.source || '').toLowerCase();
    const sourceRank = src === 'simulated' || src === 'manual' ? 0 : src === 'tianditu' ? 1 : 2;
    const aliasCount = Array.isArray(row.aliases) ? row.aliases.length : 0;
    const idNum = Number(row.id);
    const safeId = Number.isFinite(idNum) ? idNum : Number.MAX_SAFE_INTEGER;
    return [typeRank, sourceRank, -aliasCount, safeId];
}

function comparePlaceRank(a: [number, number, number, number], b: [number, number, number, number]): number {
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
}

/**
 * 同名近距候选去重（如两个同名且相距 < 800m 的 POI 记录合并为优先级最高的一条）
 */
export function dedupeNearbySameNamePlaces<
    T extends { id?: any; name: string; type?: string; source?: string; aliases?: any[]; lon: number; lat: number },
>(rows: T[], maxDistM = 800): T[] {
    if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? rows.slice() : [];

    const groups = new Map<string, T[]>();
    for (const row of rows) {
        const key = normalizePlaceKey(row.name) || String(row.name || '').trim().toLowerCase();
        const list = groups.get(key) || [];
        list.push(row);
        groups.set(key, list);
    }

    const keptSet = new Set<T>();
    for (const list of groups.values()) {
        if (list.length <= 1) {
            keptSet.add(list[0]);
            continue;
        }
        const sorted = list.slice().sort((a, b) => comparePlaceRank(getPlaceDedupeRank(a), getPlaceDedupeRank(b)));
        const accepted: T[] = [];
        for (const cand of sorted) {
            const tooClose = accepted.some(
                prev =>
                    haversineDistanceM(
                        { lon: Number(prev.lon), lat: Number(prev.lat) },
                        { lon: Number(cand.lon), lat: Number(cand.lat) },
                    ) < maxDistM,
            );
            if (!tooClose) {
                accepted.push(cand);
                keptSet.add(cand);
            }
        }
    }

    return rows.filter(r => keptSet.has(r));
}

function extractAddressFromAliases(aliases: any): string | undefined {
    if (!Array.isArray(aliases)) return undefined;
    const hit = aliases.find(
        (a: any) => typeof a === 'string' && /[市区街路县]/.test(a) && a.trim().length >= 4,
    );
    return hit ? String(hit).trim() : undefined;
}

@Injectable()
export class RouteChatService {
    private readonly logger = new Logger(RouteChatService.name);

    constructor(private readonly routePlannerService: RoutePlannerService) {}

    /**
     * 解析当前指令意图：优先使用项目既有 useAgentLlm，失败/超时/非法 JSON 自动降级为确定性规则解析
     */
    private async extractIntent(
        message: string,
        history: Array<{ role: 'user' | 'assistant'; content: string }>,
        context?: RouteChatContextDto,
    ): Promise<{
        intent: ParsedRouteIntent;
        intentSource: IntentSource;
        strippedForbiddenFields: string[];
    }> {
        const ruleIntent = parseRouteIntentByRules(message);
        const disableLlm = String(process.env.ROUTE_CHAT_DISABLE_LLM || '').toLowerCase() === 'true';

        let currentIntent = ruleIntent;
        let intentSource: IntentSource = 'rule-fallback';
        let strippedForbiddenFields: string[] = [];

        if (!disableLlm) {
            try {
                const llm = useAgentLlm('航线对话意图解析');
                const recentHistory = history
                    .slice(-6)
                    .map(h => `${h.role === 'user' ? '用户' : '助手'}: ${h.content.slice(0, 300)}`)
                    .join('\n');

                const rawDockName = context?.dock?.name?.trim() || '';
                const dockIsPlaceholder = Boolean(context?.dock) && isPlaceholderPlaceName(rawDockName);
                const rawToName = context?.to?.name?.trim() || '';
                const toIsPlaceholder = Boolean(context?.to) && isPlaceholderPlaceName(rawToName);
                const realViaNames = (context?.viaPoints || [])
                    .map(p => p.name?.trim())
                    .filter((n): n is string => Boolean(n) && !isPlaceholderPlaceName(n));

                const ctxWps = Array.isArray(context?.currentWaypoints) ? context.currentWaypoints : [];
                const lastWp = ctxWps.length > 0 ? ctxWps[ctxWps.length - 1] : null;
                const endpointActions = lastWp ? sanitizeWaypointActions(lastWp.actions) : [];
                const configuredWpCount = ctxWps.filter(w => sanitizeWaypointActions(w.actions).length > 0).length;

                const safeContextSummary = {
                    hasDock: Boolean(context?.dock),
                    dockName: context?.dock && !dockIsPlaceholder ? rawDockName : null,
                    ...(dockIsPlaceholder
                        ? { dockNote: '(用户已在地图选定坐标，勿将此当作地名输出到 dockName)' }
                        : {}),
                    hasTo: Boolean(context?.to),
                    toName: context?.to && !toIsPlaceholder ? rawToName : null,
                    ...(toIsPlaceholder
                        ? { toNote: '(用户已在地图选定终点坐标，勿将此当作地名输出到 toName)' }
                        : {}),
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
                    ...(ctxWps.length >= 2
                        ? {
                              currentWaypointCount: ctxWps.length,
                              configuredActionWaypointCount: configuredWpCount,
                              endpointActions,
                          }
                        : {}),
                };

                const userPrompt = [
                    `当前表单上下文（不含坐标）：${JSON.stringify(safeContextSummary)}`,
                    recentHistory ? `近期对话：\n${recentHistory}` : '',
                    `用户最新指令：${message}`,
                    '请仅输出严格白名单 JSON：',
                ]
                    .filter(Boolean)
                    .join('\n');

                const rawText = await llm.callModelApi(LLM_SYSTEM_PROMPT, userPrompt, {
                    temperature: 0.05,
                    timeoutMs: 12000,
                });

                const cleaned = llm.cleanJsonOutput(rawText);
                const parsedRaw = JSON.parse(cleaned);
                const sanitized = sanitizeLlmIntent(parsedRaw);

                if (sanitized.strippedForbiddenFields.length > 0) {
                    strippedForbiddenFields = sanitized.strippedForbiddenFields;
                    this.logger.warn(
                        `🛡️ [RouteChat] 已拦截并剥离 LLM 越界字段: ${sanitized.strippedForbiddenFields.join(', ')}`,
                    );
                }

                // 若 LLM 返回了完全空对象但规则能解析出有效意图，回退使用规则解析
                const ruleHasSignal = Boolean(
                    ruleIntent.dockName ||
                        ruleIntent.targetNames.length > 0 ||
                        ruleIntent.toName ||
                        ruleIntent.viaRoadNames.length > 0 ||
                        ruleIntent.returnToHome !== null ||
                        ruleIntent.avoidWarningZones !== null ||
                        ruleIntent.cruiseHeight !== null ||
                        ruleIntent.speed !== null ||
                        ruleIntent.safetyMargin !== null ||
                        ruleIntent.actionOps.length > 0 ||
                        ruleIntent.actionHint === 'reset' ||
                        ruleIntent.actionHint === 'chat',
                );

                if (sanitized.hasAnySignal || !ruleHasSignal) {
                    currentIntent = sanitized.intent;
                    intentSource = 'llm';
                } else {
                    this.logger.warn('⚠️ [RouteChat] LLM 返回空意图，回退到规则解析');
                }
            } catch (err: any) {
                this.logger.warn(`⚠️ [RouteChat] LLM 意图解析失败，已降级为规则兜底: ${err?.message || err}`);
                currentIntent = ruleIntent;
                intentSource = 'rule-fallback';
            }
        }

        // 若本句是闲聊/问答，直接返回，禁止用历史航线槽位污染或误触发重新规划
        if (currentIntent.actionHint === 'chat') {
            return {
                intent: {
                    ...currentIntent,
                    chatReply: currentIntent.chatReply || ruleIntent.chatReply || DEFAULT_CHAT_REPLY,
                },
                intentSource,
                strippedForbiddenFields,
            };
        }

        // 护栏：用户未明确提及“海拔/ASL/绝对高度”且高度 < 500m 时，禁止 LLM 误判为 ASL 模式（防止太原 90m ASL 飞进地底）
        if (
            currentIntent.actionHint !== 'reset' &&
            currentIntent.heightMode === 'ASL' &&
            ruleIntent.heightMode !== 'ASL' &&
            ((currentIntent.cruiseHeight !== null && currentIntent.cruiseHeight < 500) ||
                (currentIntent.cruiseHeight === null &&
                    context?.cruiseHeight !== undefined &&
                    context?.cruiseHeight !== null &&
                    context.cruiseHeight < 500))
        ) {
            currentIntent = { ...currentIntent, heightMode: 'RELATIVE' };
        }

        // 语义理解交还给 LLM：成功返回合法 JSON 时，不再用规则正则强行覆盖/合并 actionOps（规则仅作失败/空意图时的纯兜底）

        // 若本句规则明确抓到了新起点（如“从长风桥东广场起飞…”）而 LLM 漏填 dockName，补回避免悄悄复用默认迎泽公园
        if (currentIntent.actionHint !== 'reset' && !currentIntent.dockName && ruleIntent.dockName) {
            currentIntent = { ...currentIntent, dockName: ruleIntent.dockName };
        }

        // 若本句是完整“从 A 起飞/出发…去/到 B”句式且当前为单程模式、LLM 把唯一地点放进 targetNames 而未填 toName，
        // 则将 B 视为本次单程终点，覆盖页面默认预选的终点（防止拼出“A → B → 默认太原站西广场外围”）
        if (currentIntent.actionHint !== 'reset' && !currentIntent.toName && currentIntent.dockName) {
            const hasSingleFreshDest =
                currentIntent.targetNames.length === 1 &&
                /(?:起飞|出发)/.test(message) &&
                !/(?:先去|再去|顺便|途径|途经|经过|加上|插入|并去)/.test(message);
            const isOpenLoop =
                currentIntent.returnToHome === false ||
                (currentIntent.returnToHome === null && context?.returnToHome === false);
            if (hasSingleFreshDest && isOpenLoop) {
                currentIntent = {
                    ...currentIntent,
                    toName: currentIntent.targetNames[0],
                    targetNames: [],
                };
            }
        }

        // 若本句不是 reset，历史 user 消息规则结果仅用于补齐“当前 context 也未提供”的缺失标量槽位
        // 严禁覆盖已存在于 context 的机巢/参数（例如用户已将模糊词「原南站」确认为「太原南站」，改高度时绝不能把「原南站」塞回触发重选）
        if (currentIntent.actionHint !== 'reset' && history.length > 0) {
            let histMerged = createEmptyIntent();
            for (const item of history.slice(-6)) {
                if (item.role !== 'user') continue;
                const hi = parseRouteIntentByRules(item.content);
                if (hi.actionHint === 'reset') {
                    histMerged = createEmptyIntent();
                    continue;
                }
                if (hi.actionHint === 'chat') {
                    continue;
                }
                histMerged = mergeIntents(histMerged, hi);
            }
            const hasCtxDock = Boolean(context?.dock);
            const hasCtxReturnToHome = typeof context?.returnToHome === 'boolean';
            const hasCtxAvoidWarning = typeof context?.avoidWarningZones === 'boolean';
            const hasCtxHeight = context?.cruiseHeight !== undefined && context?.cruiseHeight !== null;
            const hasCtxHeightMode = context?.heightMode === 'RELATIVE' || context?.heightMode === 'ASL';
            const hasCtxSpeed = context?.speed !== undefined && context?.speed !== null;
            const hasCtxMargin = context?.safetyMargin !== undefined && context?.safetyMargin !== null;

            currentIntent = {
                ...currentIntent,
                dockName: currentIntent.dockName ?? (hasCtxDock ? null : histMerged.dockName),
                returnToHome:
                    currentIntent.returnToHome !== null
                        ? currentIntent.returnToHome
                        : hasCtxReturnToHome
                          ? null
                          : histMerged.returnToHome,
                avoidWarningZones:
                    currentIntent.avoidWarningZones !== null
                        ? currentIntent.avoidWarningZones
                        : hasCtxAvoidWarning
                          ? null
                          : histMerged.avoidWarningZones,
                cruiseHeight:
                    currentIntent.cruiseHeight !== null
                        ? currentIntent.cruiseHeight
                        : hasCtxHeight
                          ? null
                          : histMerged.cruiseHeight,
                heightMode:
                    currentIntent.heightMode ?? (hasCtxHeightMode ? null : histMerged.heightMode),
                speed:
                    currentIntent.speed !== null
                        ? currentIntent.speed
                        : hasCtxSpeed
                          ? null
                          : histMerged.speed,
                safetyMargin:
                    currentIntent.safetyMargin !== null
                        ? currentIntent.safetyMargin
                        : hasCtxMargin
                          ? null
                          : histMerged.safetyMargin,
            };
        }

        // 若用户最新消息明确说出「最后去/终点是 X」，且当前为非闭环模式但 LLM 未填写 toName，则直接设为 toName（覆盖页面默认终点）
        if (currentIntent.actionHint !== 'reset' && !currentIntent.toName) {
            const finalToMatch = message.match(
                /(?:最后去|最后到|终点是|终点设为|终点为)\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24})/,
            );
            const isOpenLoop = currentIntent.returnToHome === false || (currentIntent.returnToHome === null && context?.returnToHome === false);
            if (finalToMatch && isOpenLoop) {
                const explicitTo = cleanPlaceToken(finalToMatch[1]);
                if (explicitTo && !isPlaceholderPlaceName(explicitTo)) {
                    currentIntent.toName = explicitTo;
                    currentIntent.targetNames = currentIntent.targetNames.filter(n => n !== explicitTo);
                }
            }
        }

        return {
            intent: currentIntent,
            intentSource,
            strippedForbiddenFields,
        };
    }

    /**
     * 解析单个地名（校验 confirmPlaceSelections 并查询 PostGIS places，严禁信任前端坐标）
     */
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

        // 若带“机巢/机场/起飞点”后缀查不到，剥离后缀兜底重试
        if (rows.length === 0) {
            const stripped = cleanQuery.replace(/(?:机巢|机场|起飞点)$/, '').trim();
            if (stripped && stripped.length >= 2 && stripped !== cleanQuery) {
                rows = await this.routePlannerService.searchPlaces(stripped, undefined, 20);
            }
        }

        // 1. 优先在去重前的原始 rows 上校验 confirmPlaceSelections（避免刚缓存或高优先级近距记录被吞掉）
        let cachedAllRows: any[] | null = null;
        if (confirmed) {
            let hit = rows.find((r: any) => String(r.id) === String(confirmed.placeId));
            if (!hit) {
                // #50：用户点选天地图刚缓存进 places 的新记录，其 name 可能与原始 query 不完全包含，兜底全库按 id 查找（仍以 DB 真实坐标为准）
                cachedAllRows = await this.routePlannerService.searchPlaces(undefined, undefined, 200);
                hit = cachedAllRows.find((r: any) => String(r.id) === String(confirmed.placeId));
            }
            if (hit) {
                return { status: 'resolved', place: toCandidate(hit) };
            }
        }

        // 严格 ILIKE 仍查不到时，拉取全量地点库（~109 条，毫秒级）做归一化模糊兜底
        let fromFuzzyFallback = false;
        if (rows.length === 0) {
            const allRows = cachedAllRows ?? (await this.routePlannerService.searchPlaces(undefined, undefined, 200));
            rows = fuzzyMatchPlaces(cleanQuery, allRows);
            fromFuzzyFallback = rows.length > 0;
        }

        if (rows.length === 0) {
            return { status: 'not_found', query: cleanQuery };
        }

        // 同名近距（< 800m）候选去重
        rows = dedupeNearbySameNamePlaces(rows, 800);

        // 2. 精确匹配（name 或 aliases 完全相等，不含归一化模糊兜底结果）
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

        // 3. 模糊命中判断（单候选直接 resolved，多候选走消歧）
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

    private findNamedPlaceIndexInWaypoints(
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

    private inheritActionsFromPrevious(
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

    private applyActionOpsToWaypoints(params: {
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
                const idx = this.findNamedPlaceIndexInWaypoints(t.name, [t], waypoints);
                if (idx >= 0 && idx > 0 && !idxs.includes(idx)) idxs.push(idx);
            }
            return idxs;
        };

        for (const op of actionOps) {
            if (op.scope === 'clear') {
                const clearFn = (wp: any) => {
                    const prev = sanitizeWaypointActions(wp.actions);
                    if (!op.clearMode || op.clearMode === 'all') {
                        wp.actions = [];
                    } else {
                        wp.actions = prev.filter(a => a.type !== op.clearMode);
                    }
                };
                if (op.targetName) {
                    const idx = this.findNamedPlaceIndexInWaypoints(op.targetName, namedPool, waypoints);
                    if (idx >= 0) {
                        clearFn(waypoints[idx]);
                        summaries.push(`已清空航点 #${waypoints[idx].seq ?? idx + 1}（${op.targetName}）的${op.clearMode === 'all' || !op.clearMode ? '全部动作' : op.clearMode}`);
                    } else {
                        warnings.push(`当前航线未找到「${op.targetName}」，未清空动作`);
                    }
                } else {
                    for (const wp of waypoints) clearFn(wp);
                    const modeLabel =
                        op.clearMode === 'takePhoto'
                            ? '拍照'
                            : op.clearMode === 'hover'
                              ? '悬停'
                              : op.clearMode === 'gimbalPitch'
                                ? '云台俯仰'
                                : op.clearMode === 'rotateYaw'
                                  ? '航向角'
                                  : '全部动作';
                    summaries.push(`已清空所有航点的${modeLabel}`);
                }
                continue;
            }

            const opActions = sanitizeWaypointActions(op.actions);
            if (opActions.length === 0) continue;
            const actText = formatWaypointActionsSummary(opActions);

            if (op.scope === 'target' && op.targetName) {
                const idx = this.findNamedPlaceIndexInWaypoints(op.targetName, namedPool, waypoints);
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
                // 点对点直飞无中间巡检点 -> 自动挂载到终点并明确提示
                const idx = Math.max(0, lastDisplayIdx);
                waypoints[idx].actions = mergeWaypointActions(waypoints[idx].actions || [], opActions);
                const endLabel = to?.name || '终点';
                summaries.push(`当前为点对点直飞，已为终点 #${waypoints[idx].seq ?? idx + 1}（${endLabel}）设置：${actText}`);
            }
        }

        return { summaries, warnings };
    }

    private isActionOnlyUpdate(
        message: string,
        intent: ParsedRouteIntent,
        context?: RouteChatContextDto,
    ): boolean {
        if (intent.actionOps.length === 0) return false;
        if (!context?.currentWaypoints || context.currentWaypoints.length < 2) return false;
        if (
            intent.cruiseHeight !== null ||
            intent.heightMode !== null ||
            intent.speed !== null ||
            intent.safetyMargin !== null ||
            intent.returnToHome !== null ||
            intent.avoidWarningZones !== null ||
            intent.viaRoadNames.length > 0
        ) {
            return false;
        }
        if (/(?:起飞|出发|先去|再去|顺便去|加上|插入|飞往|飞向|飞到|规划|重新生成)/.test(message)) {
            return false;
        }
        const ctxDockName = context.dock?.name?.trim() || '';
        if (intent.dockName && (!ctxDockName || normalizePlaceKey(intent.dockName) !== normalizePlaceKey(ctxDockName))) {
            return false;
        }
        const opTargetNames = new Set(
            intent.actionOps.map(op => op.targetName).filter((n): n is string => Boolean(n)).map(n => normalizePlaceKey(n)),
        );
        const ctxPlaceNames = new Set(
            [
                context.dock?.name,
                context.to?.name,
                ...(context.viaPoints || []).map(p => p.name),
            ]
                .filter((n): n is string => Boolean(n && !isPlaceholderPlaceName(n)))
                .map(n => normalizePlaceKey(n)),
        );
        const allMentionedKnown = [...intent.targetNames, ...(intent.toName ? [intent.toName] : [])].every(n => {
            const key = normalizePlaceKey(n);
            return opTargetNames.has(key) || ctxPlaceNames.has(key);
        });
        return allMentionedKnown;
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

    async chat(dto: RouteChatDto): Promise<RouteChatResponse> {
        const message = (dto.message || '').trim();
        const history = dto.history || [];
        const context = dto.context;
        const confirmSelections = dto.confirmPlaceSelections || [];

        const { intent, intentSource, strippedForbiddenFields } = await this.extractIntent(
            message,
            history,
            context,
        );

        const resolvedPlaces: ResolvedPlaces = {
            dock: null,
            targets: [],
            to: null,
            viaRoads: [],
        };
        const warnings: string[] = [];

        // 0. 重置指令
        if (intent.actionHint === 'reset') {
            return {
                status: 'need_info',
                action: 'reset',
                reply: '已清空当前规划意图。请告诉我机巢位置、巡检目标点，以及期望的飞行高度和速度。',
                intentSource,
                parsedIntent: intent,
                questions: [
                    {
                        field: 'reset',
                        label: '重新规划',
                        prompt: '可直接输入示例指令开始规划',
                        suggestions: ['从迎泽公园起飞巡检太原站，高度120m，速度10m/s'],
                    },
                ],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
            };
        }

        // 0b. 轻量闲聊 / 身份问答 / 使用引导（绝不查库、绝不重跑 planRoute）
        if (intent.actionHint === 'chat') {
            return {
                status: 'chat',
                reply: intent.chatReply || DEFAULT_CHAT_REPLY,
                intentSource,
                parsedIntent: intent,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
            };
        }

        // 0c. 仅更新航点动作的快速路径（不重跑 A*，保留手动微调后的航点与坐标）
        if (this.isActionOnlyUpdate(message, intent, context)) {
            try {
                const ctxDock = context!.dock
                    ? {
                          id: 'context-dock',
                          name: context!.dock.name && !isPlaceholderPlaceName(context!.dock.name) ? context!.dock.name.trim() : '地图选定机巢',
                          type: 'takeoff',
                          lon: Number(context!.dock.lon),
                          lat: Number(context!.dock.lat),
                      }
                    : null;
                const ctxTargets = (context!.viaPoints || []).map((p, idx) => ({
                    id: `context-target-${idx}`,
                    name: p.name && !isPlaceholderPlaceName(p.name) ? p.name.trim() : `巡检点${idx + 1}`,
                    type: 'poi',
                    lon: Number(p.lon),
                    lat: Number(p.lat),
                }));
                const ctxTo = context!.to
                    ? {
                          id: 'context-to',
                          name: context!.to.name && !isPlaceholderPlaceName(context!.to.name) ? context!.to.name.trim() : '地图选定终点',
                          type: 'poi',
                          lon: Number(context!.to.lon),
                          lat: Number(context!.to.lat),
                      }
                    : null;

                resolvedPlaces.dock = ctxDock;
                resolvedPlaces.targets = ctxTargets;
                resolvedPlaces.to = ctxTo;
                resolvedPlaces.viaRoads = context!.viaRoads || [];

                const clonedWps = context!.currentWaypoints!.map(w => ({
                    ...w,
                    actions: sanitizeWaypointActions(w.actions),
                }));

                const isLoop = Boolean(
                    context!.returnToHome ??
                        (clonedWps.length >= 3 && haversineDistanceM(clonedWps[0], clonedWps[clonedWps.length - 1]) < 5),
                );
                const applied = this.applyActionOpsToWaypoints({
                    waypoints: clonedWps,
                    actionOps: intent.actionOps,
                    isClosedLoop: isLoop,
                    dock: ctxDock,
                    targets: ctxTargets,
                    to: ctxTo,
                });
                warnings.push(...applied.warnings);

                const validated = await this.routePlannerService.validateExistingRoute({
                    waypoints: clonedWps,
                    heightMode: context!.heightMode || 'RELATIVE',
                    safetyMargin: context!.safetyMargin ?? 30,
                    speed: context!.speed ?? 10,
                });

                const routeResult = {
                    ...validated,
                    returnToHome: isLoop,
                    heightMode: context!.heightMode || 'RELATIVE',
                    cruiseHeight: context!.cruiseHeight ?? 120,
                    safetyMarginM: context!.safetyMargin ?? 30,
                    actionOnlyUpdate: true,
                };

                const replyLines = ['已更新航点动作（未重新规划航线）：'];
                if (applied.summaries.length > 0) {
                    replyLines.push(...applied.summaries.map(s => `• ${s}`));
                } else {
                    replyLines.push('• 未匹配到可更新的目标航点');
                }
                if (applied.warnings.length > 0) {
                    replyLines.push(`备注：${applied.warnings.join('；')}。`);
                }

                return {
                    status: 'planned',
                    reply: replyLines.join('\n'),
                    intentSource,
                    parsedIntent: intent,
                    questions: [],
                    ambiguities: [],
                    resolvedPlaces,
                    warnings,
                    routeResult,
                    strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
                };
            } catch (err: any) {
                return {
                    status: 'error',
                    errorCode: 'ACTION_UPDATE_FAILED',
                    reply: err?.message || '更新航点动作失败，请稍后重试。',
                    intentSource,
                    parsedIntent: intent,
                    questions: [],
                    ambiguities: [],
                    resolvedPlaces,
                    warnings,
                    strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
                };
            }
        }

        // 1. 先解析地名与道路名（查 PostGIS）
        const ambiguities: ChatAmbiguity[] = [];
        const notFoundPlaces: string[] = [];
        const notFoundEntries: UnmatchedPlaceEntry[] = [];
        const addNotFound = (role: 'dock' | 'target' | 'to', query: string) => {
            if (!notFoundPlaces.includes(query)) notFoundPlaces.push(query);
            if (!notFoundEntries.some(e => e.role === role && e.query === query)) {
                notFoundEntries.push({ role, query });
            }
        };
        let dbError: string | null = null;

        try {
            // 1a. 机巢（已带坐标且为占位名/与上下文同名时直接复用，绝不查库）
            const requestedDockName =
                intent.dockName && !isPlaceholderPlaceName(intent.dockName) ? intent.dockName.trim() : null;
            const ctxDockName = context?.dock?.name?.trim() || '';
            const reuseContextDock =
                Boolean(context?.dock) &&
                (!requestedDockName || (ctxDockName && !isPlaceholderPlaceName(ctxDockName) && requestedDockName === ctxDockName));

            if (reuseContextDock && context?.dock) {
                resolvedPlaces.dock = {
                    id: 'context-dock',
                    name: !isPlaceholderPlaceName(ctxDockName) ? ctxDockName : '地图选定机巢',
                    type: 'takeoff',
                    lon: Number(context.dock.lon),
                    lat: Number(context.dock.lat),
                };
            } else if (requestedDockName) {
                const res = await this.resolveSinglePlace('dock', requestedDockName, confirmSelections);
                if (res.status === 'resolved') {
                    resolvedPlaces.dock = res.place;
                } else if (res.status === 'ambiguous') {
                    ambiguities.push(res.ambiguity);
                } else {
                    addNotFound('dock', res.query);
                }
            }

            // 1b. 巡检目标点（过滤占位名；同名已带坐标时复用上下文）
            const requestedTargets = intent.targetNames
                .map(n => n.trim())
                .filter(n => Boolean(n) && !isPlaceholderPlaceName(n));

            if (requestedTargets.length > 0) {
                for (const name of requestedTargets) {
                    const ctxMatchIdx = (context?.viaPoints || []).findIndex(
                        p => p.name && !isPlaceholderPlaceName(p.name) && p.name.trim() === name,
                    );
                    if (ctxMatchIdx >= 0 && context?.viaPoints) {
                        const cp = context.viaPoints[ctxMatchIdx];
                        if (!resolvedPlaces.targets.some(t => t.id === `context-target-${ctxMatchIdx}`)) {
                            resolvedPlaces.targets.push({
                                id: `context-target-${ctxMatchIdx}`,
                                name: cp.name!.trim(),
                                type: 'poi',
                                lon: Number(cp.lon),
                                lat: Number(cp.lat),
                            });
                        }
                        continue;
                    }

                    const res = await this.resolveSinglePlace('target', name, confirmSelections);
                    if (res.status === 'resolved') {
                        if (!resolvedPlaces.targets.some(t => t.id === res.place.id)) {
                            resolvedPlaces.targets.push(res.place);
                        }
                    } else if (res.status === 'ambiguous') {
                        ambiguities.push(res.ambiguity);
                    } else {
                        addNotFound('target', res.query);
                    }
                }
            } else if (context?.viaPoints && context.viaPoints.length > 0) {
                resolvedPlaces.targets = context.viaPoints.map((p, idx) => ({
                    id: `context-target-${idx}`,
                    name: p.name && !isPlaceholderPlaceName(p.name) ? p.name.trim() : `巡检点${idx + 1}`,
                    type: 'poi',
                    lon: Number(p.lon),
                    lat: Number(p.lat),
                }));
            }

            // 1c. 单程终点（过滤占位名；同名或本句未改终点且当前为单程模式时直接复用上下文）
            const requestedToName =
                intent.toName && !isPlaceholderPlaceName(intent.toName) ? intent.toName.trim() : null;
            const ctxToName = context?.to?.name?.trim() || '';
            const effectiveOpenLoop =
                intent.returnToHome === false ||
                (intent.returnToHome === null && context?.returnToHome === false);
            const reuseContextTo =
                Boolean(context?.to) &&
                effectiveOpenLoop &&
                (!requestedToName || (ctxToName && !isPlaceholderPlaceName(ctxToName) && requestedToName === ctxToName));

            if (reuseContextTo && context?.to) {
                resolvedPlaces.to = {
                    id: 'context-to',
                    name: !isPlaceholderPlaceName(ctxToName) ? ctxToName : '地图选定终点',
                    type: 'poi',
                    lon: Number(context.to.lon),
                    lat: Number(context.to.lat),
                };
            } else if (requestedToName) {
                const res = await this.resolveSinglePlace('to', requestedToName, confirmSelections);
                if (res.status === 'resolved') {
                    resolvedPlaces.to = res.place;
                } else if (res.status === 'ambiguous') {
                    ambiguities.push(res.ambiguity);
                } else {
                    addNotFound('to', res.query);
                }
            }

            // 1d. 沿途道路校验
            const roadCandidates =
                intent.viaRoadNames.length > 0 ? intent.viaRoadNames : context?.viaRoads || [];
            if (roadCandidates.length > 0) {
                const matchedRoads: string[] = [];
                for (const road of roadCandidates) {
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
            if (err instanceof ServiceUnavailableException) {
                dbError = err.message;
            } else {
                dbError = `空间地点检索失败：${err?.message || err}`;
            }
        }

        if (dbError) {
            return {
                status: 'error',
                errorCode: 'GEO_DB_UNAVAILABLE',
                reply: dbError,
                intentSource,
                parsedIntent: intent,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
            };
        }

        // 2. 存在多候选歧义 -> 优先请用户点选消歧
        if (ambiguities.length > 0) {
            const labels = ambiguities.map(a => `「${a.query}」（${a.candidates.length}个候选）`).join('、');
            return {
                status: 'need_disambiguation',
                reply: `检测到以下地点有多个匹配项：${labels}。请点击候选位置确认具体坐标。`,
                intentSource,
                parsedIntent: intent,
                questions: [],
                ambiguities,
                resolvedPlaces,
                warnings,
                strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
            };
        }

        // 3. 计算是否机巢闭环（默认 true 适配机场/机巢业务）
        let isClosedLoop = true;
        if (intent.returnToHome === false) {
            isClosedLoop = false;
        } else if (intent.returnToHome === true) {
            isClosedLoop = true;
        } else if (resolvedPlaces.to && resolvedPlaces.dock) {
            isClosedLoop = haversineDistanceM(resolvedPlaces.dock, resolvedPlaces.to) < 5;
        } else if (context?.returnToHome === false && context?.to) {
            isClosedLoop = false;
        }

        // 3b. 对 targets 自身做相邻 < 5m 去重；非闭环时剔除 targets 中与 to 距离 < 5m 或相同非 context- id 的重复点
        if (resolvedPlaces.targets.length > 1) {
            const dedupedTargets: PlaceCandidate[] = [];
            for (const pt of resolvedPlaces.targets) {
                const prev = dedupedTargets[dedupedTargets.length - 1];
                if (prev && haversineDistanceM(prev, pt) < 5) continue;
                dedupedTargets.push(pt);
            }
            resolvedPlaces.targets = dedupedTargets;
        }
        if (!isClosedLoop && resolvedPlaces.to) {
            const toPt = resolvedPlaces.to;
            const toIsRealId = Boolean(toPt.id) && !String(toPt.id).startsWith('context-');
            resolvedPlaces.targets = resolvedPlaces.targets.filter(t => {
                if (toIsRealId && t.id && !String(t.id).startsWith('context-') && String(t.id) === String(toPt.id)) {
                    return false;
                }
                return haversineDistanceM(t, toPt) >= 5;
            });
        }

        // 4. 缺失参数 / 未找到地名追问
        const questions: ChatQuestion[] = [];

        if (notFoundPlaces.length > 0) {
            const samples = await this.fetchSuggestionsByType(undefined, 4);
            questions.push({
                field: 'place_not_found',
                label: '地点未找到',
                prompt: `地点库中未找到：${notFoundPlaces.join('、')}，请换用具体地标名称或从地图点选`,
                suggestions: samples,
            });
        }

        if (!resolvedPlaces.dock && !intent.dockName) {
            const dockSuggestions = await this.fetchSuggestionsByType('takeoff', 3);
            questions.push({
                field: 'dock',
                label: '起降机巢',
                prompt: '请指定起降机巢位置',
                suggestions: dockSuggestions.length > 0 ? dockSuggestions : ['迎泽公园南门广场'],
            });
        }

        const hasTargetOrTo = isClosedLoop
            ? resolvedPlaces.targets.length > 0
            : Boolean(resolvedPlaces.to || resolvedPlaces.targets.length > 0);
        const hasUnresolvedTargetName = isClosedLoop
            ? intent.targetNames.length > 0
            : Boolean(intent.toName || intent.targetNames.length > 0);

        if (!hasTargetOrTo && !hasUnresolvedTargetName) {
            const poiSuggestions = await this.fetchSuggestionsByType('poi', 4);
            questions.push({
                field: 'target',
                label: isClosedLoop ? '巡检目标' : '目标终点',
                prompt: isClosedLoop ? '请补充至少 1 个巡检目标点' : '请指定飞行终点或巡检目标点',
                suggestions: poiSuggestions.length > 0 ? poiSuggestions : ['太原站', '五一广场', '柳巷'],
            });
        }

        const effectiveHeight = intent.cruiseHeight ?? context?.cruiseHeight ?? null;
        const effectiveSpeed = intent.speed ?? context?.speed ?? null;
        let effectiveHeightMode: 'RELATIVE' | 'ASL' = intent.heightMode ?? context?.heightMode ?? 'RELATIVE';
        const effectiveSafetyMargin = intent.safetyMargin ?? context?.safetyMargin ?? 30;
        const effectiveAvoidWarningZones = Boolean(intent.avoidWarningZones ?? context?.avoidWarningZones ?? false);

        if (
            effectiveHeightMode === 'ASL' &&
            effectiveHeight !== null &&
            effectiveHeight < 500 &&
            !/(?:海拔|ASL|绝对高度)/i.test(message)
        ) {
            effectiveHeightMode = 'RELATIVE';
            intent.heightMode = 'RELATIVE';
            warnings.push(`未提及海拔/ASL 且高度 ${effectiveHeight}m 小于地面海拔，已自动按相对起飞高度模式规划`);
        }

        if (effectiveHeight === null) {
            questions.push({
                field: 'cruiseHeight',
                label: '巡航高度',
                prompt: '请确认巡航高度（建议相对起飞点 120m）',
                suggestions: ['高度120m', '高度100m', '高度150m'],
            });
        }

        if (effectiveSpeed === null) {
            questions.push({
                field: 'speed',
                label: '巡航速度',
                prompt: '请确认巡航速度（建议 10m/s）',
                suggestions: ['速度10m/s', '速度8m/s', '速度12m/s'],
            });
        }

        if (questions.length > 0) {
            const replyParts = questions.map(q => q.prompt);
            const hasDefaultParams = questions.some(q => q.field === 'cruiseHeight' || q.field === 'speed');
            const tail =
                hasDefaultParams && questions.every(q => q.field === 'cruiseHeight' || q.field === 'speed')
                    ? '可直接回复“高度120m 速度10m/s”或点击下方建议一键确认。'
                    : '';
            return {
                status: 'need_info',
                reply: `${replyParts.join('；')}。${tail}`.trim(),
                intentSource,
                parsedIntent: intent,
                questions,
                ambiguities: [],
                resolvedPlaces,
                warnings,
                strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
                ...(notFoundEntries.length > 0 ? { unmatchedPlaces: notFoundEntries } : {}),
            };
        }

        // 5. 参数齐全 -> 确定性规划
        const dock = resolvedPlaces.dock!;
        const cruiseHeight = effectiveHeight!;
        const speed = effectiveSpeed!;

        const planPayload: any = {
            from: { lon: dock.lon, lat: dock.lat },
            viaRoads: resolvedPlaces.viaRoads,
            cruiseHeight,
            heightMode: effectiveHeightMode,
            speed,
            safetyMargin: effectiveSafetyMargin,
            returnToHome: isClosedLoop,
            avoidWarningZones: effectiveAvoidWarningZones,
        };

        let viaPointsForPlan: PlaceCandidate[] = resolvedPlaces.targets;
        let toForPlan: PlaceCandidate | null = resolvedPlaces.to;

        if (isClosedLoop) {
            planPayload.viaPoints = viaPointsForPlan.map(p => ({ lon: p.lon, lat: p.lat }));
        } else {
            if (!toForPlan && viaPointsForPlan.length > 0) {
                toForPlan = viaPointsForPlan[viaPointsForPlan.length - 1];
                viaPointsForPlan = viaPointsForPlan.slice(0, -1);
                resolvedPlaces.to = toForPlan;
                resolvedPlaces.targets = viaPointsForPlan;
            }
            if (toForPlan) {
                planPayload.to = { lon: toForPlan.lon, lat: toForPlan.lat };
            }
            planPayload.viaPoints = viaPointsForPlan.map(p => ({ lon: p.lon, lat: p.lat }));
        }

        try {
            const routeResult = await this.routePlannerService.planRoute(planPayload);
            let actionSummaries: string[] = [];
            if (Array.isArray(routeResult?.waypoints) && routeResult.waypoints.length > 0) {
                // 改高度/速度重算时按坐标近距保留之前已配置的航点动作
                this.inheritActionsFromPrevious(routeResult.waypoints, context?.currentWaypoints);
                if (intent.actionOps.length > 0) {
                    const applied = this.applyActionOpsToWaypoints({
                        waypoints: routeResult.waypoints,
                        actionOps: intent.actionOps,
                        isClosedLoop: Boolean(routeResult?.returnToHome ?? isClosedLoop),
                        dock,
                        targets: viaPointsForPlan,
                        to: toForPlan,
                    });
                    actionSummaries = applied.summaries;
                    warnings.push(...applied.warnings);
                }
            }
            const baseReply = this.buildPlannedReply({
                isClosedLoop: Boolean(routeResult?.returnToHome ?? isClosedLoop),
                dockName: dock.name,
                targetNames: viaPointsForPlan.map(p => p.name),
                toName: toForPlan?.name || null,
                viaRoads: resolvedPlaces.viaRoads,
                cruiseHeight,
                heightMode: effectiveHeightMode,
                speed,
                routeResult,
                warnings,
            });
            const reply =
                actionSummaries.length > 0
                    ? `${baseReply}\n航点动作：\n${actionSummaries.map(s => `• ${s}`).join('\n')}`
                    : baseReply;

            return {
                status: 'planned',
                reply,
                intentSource,
                parsedIntent: intent,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                routeResult,
                strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
            };
        } catch (err: any) {
            const isBad = err instanceof BadRequestException;
            const isUnavail = err instanceof ServiceUnavailableException;
            return {
                status: 'error',
                errorCode: isUnavail ? 'GEO_DB_UNAVAILABLE' : isBad ? 'NO_COMPLIANT_ROUTE' : 'PLAN_FAILED',
                reply: err?.message || '航线规划失败，请检查目标点、高度或安全余量后重试。',
                intentSource,
                parsedIntent: intent,
                questions: [],
                ambiguities: [],
                resolvedPlaces,
                warnings,
                strippedForbiddenFields: strippedForbiddenFields.length ? strippedForbiddenFields : undefined,
            };
        }
    }
}
