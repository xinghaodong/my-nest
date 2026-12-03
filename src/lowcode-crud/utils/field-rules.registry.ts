export interface FieldRulePreset {
    value: string;
    label: string;
    patternSource: string;
    flags?: string;
    message: string;
    aiHint?: string;
}

export interface ClientFieldRulePreset {
    value: string;
    label: string;
    patternSource: string;
    flags: string;
    message: string;
}

/**
 * 低代码统一字段格式校验规则注册中心（Single Source of Truth）
 * 新增校验规则只需在此数组中追加配置：
 * - 自动注入 AI 架构师提示词（lowcode-crud.ai.ts）
 * - 自动用于后端表单入库校验（lowcode-crud.service.ts）
 * - 通过 GET /lowcode-crud/rule-presets 下发给前端表单设计器与 AI 工厂同步消费
 */
export const FIELD_RULE_PRESETS: readonly FieldRulePreset[] = [
    {
        value: 'none',
        label: '无限制 (任意文本)',
        patternSource: '',
        message: '',
        aiHint: '不限制输入格式',
    },
    {
        value: 'phone',
        label: '手机号码 (11位大陆号码)',
        patternSource: '^1[3-9]\\d{9}$',
        message: '必须为有效的11位手机号码',
        aiHint: '11位中国大陆手机号（如联系电话、手机号、紧急联系人电话）',
    },
    {
        value: 'tel',
        label: '固定电话 (含区号)',
        patternSource: '^(0\\d{2,3}-?)?\\d{7,8}$',
        message: '必须为有效的固定电话号码',
        aiHint: '企业座机/传真/带区号固话',
    },
    {
        value: 'email',
        label: '电子邮箱 (Email)',
        patternSource: '^[\\w.-]+@[\\w.-]+\\.\\w+$',
        message: '必须为有效的电子邮箱地址',
        aiHint: '邮箱地址',
    },
    {
        value: 'idCard',
        label: '身份证号 (18位大陆号码)',
        patternSource: '(^\\d{15}$)|(^\\d{18}$)|(^\\d{17}(\\d|X|x)$)',
        message: '必须为有效的身份证号码',
        aiHint: '居民身份证号',
    },
    {
        value: 'number',
        label: '纯数字 (仅允许 0-9)',
        patternSource: '^[0-9]+$',
        message: '必须为纯数字',
        aiHint: '仅数字字符编码/卡号/流水号',
    },
    {
        value: 'positiveInteger',
        label: '正整数 (大于0的整数)',
        patternSource: '^[1-9]\\d*$',
        message: '必须为大于0的正整数',
        aiHint: '大于0的文本型整数编码',
    },
    {
        value: 'decimal2',
        label: '金额/小数 (最多两位小数)',
        patternSource: '^(0|[1-9]\\d*)(\\.\\d{1,2})?$',
        message: '必须为合法数字（最多两位小数）',
        aiHint: '文本型金额或保留两位小数的非负数值',
    },
    {
        value: 'url',
        label: '网址链接 (HTTP/HTTPS)',
        patternSource: '^https?:\\/\\/[^\\s]+$',
        message: '必须为 http:// 或 https:// 开头的有效网址',
        aiHint: '网页/回调/外部链接 URL',
    },
    {
        value: 'creditCode',
        label: '统一社会信用代码 (18位)',
        patternSource: '^[0-9A-HJ-NPQRTUWXY]{2}\\d{6}[0-9A-HJ-NPQRTUWXY]{10}$',
        message: '必须为18位统一社会信用代码',
        aiHint: '企业税号/统一社会信用代码',
    },
];

const PRESET_MAP = new Map<string, FieldRulePreset>(FIELD_RULE_PRESETS.map(item => [item.value, item]));

export function isValidRuleType(raw: unknown): raw is string {
    return typeof raw === 'string' && PRESET_MAP.has(raw.trim());
}

export function normalizeRuleType(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const clean = raw.trim();
    if (!clean || !PRESET_MAP.has(clean)) return undefined;
    return clean;
}

export function getFieldRulePreset(ruleType?: string): (FieldRulePreset & { regex: RegExp }) | null {
    if (!ruleType || ruleType === 'none') return null;
    const preset = PRESET_MAP.get(ruleType);
    if (!preset || !preset.patternSource) return null;
    return {
        ...preset,
        regex: new RegExp(preset.patternSource, preset.flags || ''),
    };
}

export function getClientRulePresets(): ClientFieldRulePreset[] {
    return FIELD_RULE_PRESETS.map(item => ({
        value: item.value,
        label: item.label,
        patternSource: item.patternSource,
        flags: item.flags || '',
        message: item.message,
    }));
}

export function buildAiRuleTypesPromptGuide(): string {
    return FIELD_RULE_PRESETS.map(
        item => `"${item.value}" (${item.aiHint || item.label})`,
    ).join('、');
}
