import { LlmToolCall } from '../../common/llm/use-agent-llm';
import { WaypointAction, normalizeAircraftHeadingDeg, sanitizeWaypointActions } from '../planner/waypoint-actions';
import { cleanPlaceToken, cleanRoadToken, dedupeStrings, isPlaceholderPlaceName, parseFiniteInRange } from './place-matcher';
import { ActionOpIntent } from './route-action-applier';
import { DEFAULT_CHAT_REPLY } from './route-agent.tools';

const ROAD_SUFFIX_RE = /(?:大街|大道|主干道|快速路|高速|高架|环路|公路|路|街|巷|桥)$/;

const CHITCHAT_SIGNAL_RE =
    /(?:你是谁|你叫什么|你能干嘛|你能帮我|能做什么|有什么功能|你会什么|怎么用|使用说明|怎么规划|如何使用|你好|您好|哈喽|在吗|早上好|下午好|晚上好|谢谢|多谢|感谢|辛苦了|好棒|厉害|真聪明|拜拜|再见)/;

const QUERY_SIGNAL_RE =
    /(?:能看到|看得到|看到.{0,8}航线|当前航线|这条航线|已保存.{0,6}航线|有几个|多少个|几个航点|航点数|多长|多少米|多少公里|总距离|总里程|里程是多少|耗时多久|预计多久|多长时间|飞多高|高度是多少|速度是多少|什么速度|什么高度|什么模式|闭环还是|单程还是|从哪到哪|哪到哪|经过哪些|途经哪些|有哪些航点|哪些点|动作有哪些|有没有.{0,6}动作|配置了.{0,6}动作|配了.{0,6}动作|校验.{0,4}(?:过|通过|报告|结果)|合规吗|合规嘛|通过了吗|是什么航线)/i;

const QUERY_MUTATION_GUARD_RE =
    /(?:改成|改为|换成|换为|调到|调成|设为|设置为|修改|加上|增加|添加|插入|删除|删掉|去掉|清空|重置|重新规划|重新生成|帮我规划|从.{1,20}(?:起飞|出发|到|去)|先去|再去|沿.{1,15}(?:路|街|道)|飞往|飞向|飞到|不要俯拍|垂直俯拍|悬停\s*\d|朝正?(?:东北|东南|西南|西北|北|东|南|西)|高度\s*\d|速度\s*\d|余量\s*\d)/;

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

export function isPureRouteQuery(message: string): boolean {
    const text = (message || '').trim();
    if (!text) return false;
    return QUERY_SIGNAL_RE.test(text) && !QUERY_MUTATION_GUARD_RE.test(text);
}

function parseFallbackActionOps(text: string): ActionOpIntent[] {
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
        return [{ scope: 'clear', targetName: isValidTarget ? rawTarget : null, clearMode, actions: [] }];
    }

    const actions: WaypointAction[] = [];
    const yawNum = text.match(/(?:航向角?|偏航角?|机头朝向?)\s*(?:设为|调到|转到|朝|为|是|:|：)?\s*(-?\d{1,3}(?:\.\d+)?)\s*(?:度|°)?/i);
    if (yawNum) {
        const val = Number(yawNum[1]);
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

    const hasNegatedNadir = /(?:不要|别|不用|取消|去掉|删掉|停止|别再).{0,2}(?:垂直)?俯拍/.test(text);
    const gimbalNum = text.match(
        /(?:云台|镜头)(?:俯仰角?|角度|朝向)?\s*(?:设为|调到|转到|到|为|是|:|：)?\s*(向下|朝下|俯|向上|朝上|仰)?\s*(-?\d{1,2}(?:\.\d+)?)\s*(?:度|°)/i,
    );
    if (gimbalNum) {
        let deg = Number(gimbalNum[2]);
        if (/(?:向下|朝下|俯)/.test(gimbalNum[1] || '') && deg > 0) deg = -deg;
        actions.push({ type: 'gimbalPitch', pitchDeg: deg });
    } else if (!hasNegatedNadir && /(?:垂直俯拍|俯拍|云台朝下|镜头朝下)/.test(text)) {
        actions.push({ type: 'gimbalPitch', pitchDeg: -90 });
    } else if (/斜拍/.test(text)) {
        const m = text.match(/斜拍\s*(\d{1,2})?/);
        actions.push({ type: 'gimbalPitch', pitchDeg: m?.[1] ? -Math.abs(Number(m[1])) : -45 });
    } else if (hasNegatedNadir || /(?:平拍|水平拍|朝前拍|往前拍|平视|云台水平|镜头水平)/.test(text)) {
        actions.push({ type: 'gimbalPitch', pitchDeg: 0 });
    }

    const hoverMatch = text.match(/悬停\s*(\d{1,3}(?:\.\d+)?)\s*(?:s|秒)/i);
    if (hoverMatch) {
        const sec = Number(hoverMatch[1]);
        if (sec >= 1 && sec <= 600) actions.push({ type: 'hover', hoverTimeSec: sec });
    }
    if (/(?:拍照|拍张照|拍一张|抓拍|拍摄|垂直俯拍|俯拍|斜拍|平拍|水平拍|朝前拍)/.test(text)) {
        actions.push({ type: 'takePhoto' });
    }

    const cleanActs = sanitizeWaypointActions(actions);
    if (!cleanActs.length) return [];

    if (/(?:所有|全部|每个|各个|各)\s*(?:中间)?\s*(?:巡检点|目标点|航点|点位|点)/.test(text)) {
        return [{ scope: /所有航点|全部航点/.test(text) ? 'all' : 'all_targets', actions: cleanActs }];
    }
    if (/终点/.test(text)) {
        return [{ scope: 'end', actions: cleanActs }];
    }
    return [{ scope: 'all_targets', actions: cleanActs }];
}

/**
 * 精简离线降级解析器：仅当 LLM 超时/报错/未配置时启用，平时 100% 不介入！
 */
export function buildFallbackToolCalls(message: string): {
    toolCalls: LlmToolCall[];
    chatReply: string | null;
} {
    const text = (message || '').trim();
    if (!text) return { toolCalls: [], chatReply: DEFAULT_CHAT_REPLY };

    // 1. 重置
    if (/^(?:清空|重置|重新规划|重新开始|清除航线)(?:吧|一下|所有|全部)?[。！!]*$/.test(text)) {
        return { toolCalls: [{ id: 'fb_reset', name: 'reset_route', arguments: {} }], chatReply: null };
    }

    // 2. 纯只读查询
    if (isPureRouteQuery(text)) {
        return { toolCalls: [{ id: 'fb_query', name: 'get_current_route', arguments: {} }], chatReply: null };
    }

    const calls: LlmToolCall[] = [];

    // 3. 明确修改起点/终点
    const startChange = text.match(
        /(?:起点|起飞点|出发地|机巢)\s*(?:改成|改为|换成|换为|改到|调到|设为|定为|为|是)\s*(?:这(?:个)?|那(?:个)?)?\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24})/,
    );
    if (startChange) {
        const place = cleanPlaceToken(startChange[1]);
        if (place && !isPlaceholderPlaceName(place)) {
            calls.push({ id: 'fb_start', name: 'update_endpoint', arguments: { role: 'start', place_name: place } });
        }
    }

    const endChange = text.match(
        /(?:终点|目的地)\s*(?:改成|改为|换成|换为|改到|调到|设为|定为|为|是)\s*(?:这(?:个)?|那(?:个)?)?\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24})/,
    );
    if (endChange) {
        const place = cleanPlaceToken(endChange[1]);
        if (place && !isPlaceholderPlaceName(place)) {
            calls.push({ id: 'fb_end', name: 'update_endpoint', arguments: { role: 'end', place_name: place } });
        }
    }

    // 4. 飞行参数
    const marginMatch = text.match(/(?:安全余量|安全距离|避障距离|余量)\s*(?:设为|改成|为|是)?\s*(\d{2,3})\s*(?:m|米)?/i);
    const speedMatch =
        text.match(/(?:巡航速度|飞行速度|速度)\s*(?:设为|改成|为|是)?\s*(\d{1,2}(?:\.\d+)?)\s*(?:m[\/、]s|米每秒|米\/秒)?/i) ||
        text.match(/(\d{1,2}(?:\.\d+)?)\s*(?:m[\/、]s|米每秒|米\/秒)/i);
    const hText = text
        .replace(/(?:安全余量|安全距离|避障距离|余量)\s*(?:设为|改成|为|是)?\s*\d{2,3}\s*(?:m|米)?/gi, ' ')
        .replace(/(?:巡航速度|飞行速度|速度)\s*(?:设为|改成|为|是)?\s*\d{1,2}(?:\.\d+)?\s*(?:m[\/、]s|米每秒|米\/秒)?/gi, ' ')
        .replace(/\d{1,2}(?:\.\d+)?\s*(?:m[\/、]s|米每秒|米\/秒)/gi, ' ');
    const heightMatch =
        hText.match(/(?:巡航高度|飞行高度|相对高度|绝对高度|海拔|高度)\s*(?:设为|改成|为|是)?\s*(\d{2,4})\s*(?:m|米)?/i) ||
        hText.match(/(\d{2,4})\s*(?:m|米)(?!\/|每秒|\/秒)/i);

    const paramArgs: Record<string, any> = {};
    if (heightMatch) {
        const h = parseFiniteInRange(heightMatch[1], 20, 4500);
        if (h !== null) paramArgs.cruise_height = h;
    }
    if (speedMatch) {
        const s = parseFiniteInRange(speedMatch[1], 1, 21);
        if (s !== null) paramArgs.speed = s;
    }
    if (marginMatch) {
        const m = parseFiniteInRange(marginMatch[1], 10, 200);
        if (m !== null) paramArgs.safety_margin = m;
    }
    if (/(?:不返航|单程|单向)/.test(text)) paramArgs.return_to_home = false;
    else if (/(?:返航|闭环|往返)/.test(text)) paramArgs.return_to_home = true;
    if (/(?:海拔|ASL|绝对高度)/i.test(text)) paramArgs.height_mode = 'ASL';
    else if (/(?:相对高度|相对起飞|离地)/i.test(text)) paramArgs.height_mode = 'RELATIVE';

    const roadMatches: string[] = [];
    const roadRe = /(?:沿着|沿|顺着|贴着)\s*([\u4e00-\u9fa5A-Za-z0-9、和与及]{2,30}?(?:大街|大道|主干道|快速路|高速|高架|环路|公路|路|街|巷|桥))/g;
    let rm: RegExpExecArray | null;
    while ((rm = roadRe.exec(text)) !== null) {
        roadMatches.push(
            ...rm[1].split(/[、,，和与及]+/).map(cleanRoadToken).filter(p => p.length >= 2 && ROAD_SUFFIX_RE.test(p)),
        );
    }
    if (roadMatches.length) paramArgs.via_road_names = dedupeStrings(roadMatches, 6);
    if (Object.keys(paramArgs).length > 0) {
        calls.push({ id: 'fb_params', name: 'update_flight_params', arguments: paramArgs });
    }

    // 5. 航点动作
    const actionOps = parseFallbackActionOps(text);
    if (actionOps.length > 0) {
        calls.push({ id: 'fb_actions', name: 'update_waypoint_actions', arguments: { ops: actionOps } });
    }

    // 6. 无起终点修改时尝试从 A 到 B 新规划
    if (!startChange && !endChange) {
        const fromTo = text.match(
            /(?:从|由)\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24}?)\s*(?:起飞|出发)?\s*(?:去|到|飞往|飞向|飞到)\s*([\u4e00-\u9fa5A-Za-z0-9·\-（）()]{2,24})/,
        );
        if (fromTo) {
            const start = cleanPlaceToken(fromTo[1]);
            const end = cleanPlaceToken(fromTo[2]);
            if (start && end && !isPlaceholderPlaceName(start) && !isPlaceholderPlaceName(end)) {
                calls.unshift({
                    id: 'fb_plan',
                    name: 'plan_new_route',
                    arguments: {
                        start_name: start,
                        end_name: end,
                        return_to_home: false,
                        ...paramArgs,
                    },
                });
                const paramIdx = calls.findIndex(c => c.id === 'fb_params');
                if (paramIdx >= 0) calls.splice(paramIdx, 1);
            }
        }
    }

    if (calls.length > 0) {
        return { toolCalls: calls, chatReply: null };
    }

    if (CHITCHAT_SIGNAL_RE.test(text)) {
        return { toolCalls: [], chatReply: DEFAULT_CHAT_REPLY };
    }

    return {
        toolCalls: [],
        chatReply: '当前大模型服务暂不可用，请换用更明确的句式（如“起点改成 X”、“高度 100m”或“从 A 到 B 120m”），或稍后再试。',
    };
}
