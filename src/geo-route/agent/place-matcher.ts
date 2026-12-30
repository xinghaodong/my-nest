import { haversineDistanceM } from '../planner/geo-math';

const PLACEHOLDER_PLACE_RE =
    /^(?:地图|地图点\s*\d*|地图选点|地图点选|地图坐标|地图标记|已选坐标|已选位置|当前位置|当前机巢|当前起点|当前终点|起点|终点|机巢|起飞点|降落点|目标点|目标终点|自定义机巢|自定义点|自定义起点|自定义终点|自定义位置|巡检点\s*\d*|目标\s*\d*|选点\s*\d*|未知地点|未命名|null|undefined)$/i;

const COORD_TEXT_RE = /^-?\d+(?:\.\d+)?\s*[,，\s]\s*-?\d+(?:\.\d+)?$/;

export const SUSPICIOUS_COORD_RE = /-?\d{2,3}\.\d{3,}/;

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

export function stripOuterUnmatchedBrackets(text: string): string {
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
        if (s.split(ch).length - 1 > s.split(close).length - 1) s = s.slice(1).trim();
        else break;
    }
    while (s.endsWith(')') || s.endsWith('）')) {
        const ch = s[s.length - 1];
        const open = ch === ')' ? '(' : '（';
        if (s.split(ch).length - 1 > s.split(open).length - 1) s = s.slice(0, -1).trim();
        else break;
    }
    return s;
}

export function cleanPlaceToken(raw: string): string {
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

export function cleanRoadToken(raw: string): string {
    return (raw || '')
        .trim()
        .replace(/^(?:沿着|沿|顺着|贴着|走|经由|经过|并|再|然后|以及|和|与|及)/g, '')
        .replace(/^[“"'「『（(]+|[”"'」』）)，,。；;：:\s]+$/g, '')
        .trim()
        .slice(0, 40);
}

export function dedupeStrings(items: string[], maxLen: number): string[] {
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

export function parseFiniteInRange(val: unknown, min: number, max: number): number | null {
    if (val === null || val === undefined || val === '') return null;
    const n = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(n)) return null;
    if (n < min || n > max) return null;
    return Number(n.toFixed(1));
}

export function formatDistance(distanceM: number): string {
    if (!Number.isFinite(distanceM) || distanceM < 0) return '0 m';
    if (distanceM >= 1000) return `${(distanceM / 1000).toFixed(2)} km`;
    return `${Math.round(distanceM)} m`;
}

export function formatDuration(totalSec: number): string {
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
    if (topScore >= 92) {
        return scored.filter(s => s.score >= 92).map(s => s.row);
    }
    if (topScore >= 70) {
        return scored.filter(s => s.score >= topScore - 4 && s.score >= 70).map(s => s.row);
    }
    return scored.filter(s => s.score >= topScore).slice(0, 8).map(s => s.row);
}

function getPlaceDedupeRank(row: {
    type?: string;
    source?: string;
    aliases?: any[];
    id?: any;
}): [number, number, number, number] {
    const typeRank = row.type === 'takeoff' ? 0 : 1;
    const src = String(row.source || '').toLowerCase();
    const sourceRank = src === 'simulated' || src === 'manual' ? 0 : src === 'tianditu' ? 1 : 2;
    const aliasCount = Array.isArray(row.aliases) ? row.aliases.length : 0;
    const idNum = Number(row.id);
    const safeId = Number.isFinite(idNum) ? idNum : Number.MAX_SAFE_INTEGER;
    return [typeRank, sourceRank, -aliasCount, safeId];
}

function comparePlaceRank(
    a: [number, number, number, number],
    b: [number, number, number, number],
): number {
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

export function extractAddressFromAliases(aliases: any): string | undefined {
    if (!Array.isArray(aliases)) return undefined;
    const hit = aliases.find(
        (a: any) => typeof a === 'string' && /[市区街路县]/.test(a) && a.trim().length >= 4,
    );
    return hit ? String(hit).trim() : undefined;
}
