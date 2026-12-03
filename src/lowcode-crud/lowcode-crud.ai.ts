import { Logger } from '@nestjs/common';
import { useAgentLlm } from '../agent-flow/core/use-agent-llm';
import {
    FIELD_KEY_REGEX,
    FieldDataType,
    FieldMetadata,
    FieldOption,
    FieldWidgetType,
    GeneratedCrudSchema,
    PAGE_CODE_REGEX,
    RESERVED_FIELD_KEYS,
    TagType,
    VALID_DATA_TYPES,
    VALID_TAG_TYPES,
    VALID_WIDGET_TYPES,
} from './interfaces/field-metadata.interface';
import { buildAiRuleTypesPromptGuide, normalizeRuleType } from './utils/field-rules.registry';

const logger = new Logger('LowcodeCrudAi');

const SYSTEM_PROMPT = `你是一位资深企业级低代码平台架构师与数据建模专家。
你的任务是根据用户的自然语言业务需求，设计一个完整、可直接运行的 CRUD 业务模块元数据结构（单数据源 IR）。

【严格输出要求】
1. 必须仅输出一个合法的 JSON 对象，禁止包含任何 Markdown 注释、多余解释文字或代码块以外的内容。
2. JSON 顶层结构必须严格符合：
{
  "code": "英文小写蛇形或中划线编码，例如 employee_asset，必须以字母开头，仅含字母/数字/下划线/中划线",
  "name": "中文模块名称，如：员工固定资产台账",
  "description": "一句话模块业务描述",
  "fieldsIr": [
    {
      "key": "英文字段标识（camelCase），如 assetName",
      "label": "中文展示名称，如 资产名称",
      "dataType": "string | number | boolean | date | datetime | array | enum",
      "widgetType": "input | number | textarea | select | radio | checkbox | switch | date-picker | cascader | slider | upload | richtext",
      "searchable": true,
      "showInTable": true,
      "editable": true,
      "required": true,
      "options": [
        { "label": "使用中", "value": "in_use", "tagType": "success" }
      ],
      "placeholder": "请输入资产名称",
      "span": 12,
      "tag": true,
      "width": 140,
      "group": "可选，分组名称（仅在分组卡片 card 或标签页 tabs 布局下填写）",
      "apiUrl": "可选，仅在关联系统接口时填写",
      "defaultCurrentUser": false,
      "defaultCurrentOrg": false,
      "ruleType": "none"
    }
  ],
  "tableConfig": {
    "title": "列表标题",
    "pagination": true,
    "showSelection": true,
    "showIndex": true,
    "operationWidth": 180
  },
  "uiConfig": {
    "labelWidth": "100px",
    "labelPosition": "right",
    "size": "default",
    "dialogWidth": "680px",
    "layoutMode": "flat | card | tabs"
  }
}

【建模规范】
1. 【最高优先级】用户显式指定优先原则：用户需求中明确指定的控件类型（widgetType）、布局形态或交互形式拥有最高优先级，必须无条件遵从（例如：用户要求“文本域 / 多行文本 / textarea”必须使用 "textarea"；要求“富文本 / 图文编辑 / 图文排版 / richtext”必须使用 "richtext"；要求“级联选择 / 多级联动 / cascader”必须使用 "cascader"；要求“单选”使用 "radio"；要求“开关”使用 "switch"；要求“下拉”使用 "select"；要求“多选”使用 "checkbox"）。严禁擅自将用户指定的控件替换为其他类型。
2. 长文本默认降级原则：详情、描述、说明、备注、正文等长文本字段，在用户未显式要求富文本时，一律默认使用 widgetType: "textarea"（dataType: "string", span=24, showInTable=false）。
3. richtext 严格按需启用原则：widgetType: "richtext" 仅允许在用户需求明确要求“富文本”、“图文排版”或“带格式 HTML 编辑”时使用；严禁将普通详情、描述或长文本字段自动升级为 "richtext"。
4. 级联选择（cascader）规范：当需要多级联动/树形层级选择（如省市区、多级目录/分类）时，使用 widgetType: "cascader", dataType: "array"，并在 options 中输出带 children 的树形结构（例如：[{ "label": "一级", "value": "l1", "children": [{ "label": "二级", "value": "l2" }] }]）。
5. 表单分组容器布局（flat / card / tabs）按需启用：
   - 默认 uiConfig.layoutMode 为 "flat"（常规栅格平铺）。
   - 仅当用户明确要求“分组卡片”、“卡片分组”、“分块展示”时，设置 uiConfig.layoutMode = "card"，并为每个字段填写合理的中文 group 名称（如“基础信息”、“扩展信息”）。
   - 仅当用户明确要求“标签页”、“选项卡”、“Tab 分页”时，设置 uiConfig.layoutMode = "tabs"，并为每个字段填写对应的页签名称 group。
6. fieldsIr 数量控制在 5~10 个核心业务字段（若用户明确指定字段清单或增删微调，以用户需求为准），贴合真实中后台管理场景。
7. key 必须唯一，匹配 ^[a-zA-Z][a-zA-Z0-9_]{0,63}$，严禁使用系统保留字: id, pageId, pageCode, created_at, updated_at, createdBy, data。
8. searchable 为 true 的字段控制在 2~4 个高频检索字段（如关键名称、编码、状态、日期等）。
9. 布尔/开关语义字段（表示“是否/开启关闭”等二元状态）必须使用 dataType: "boolean" 且 widgetType 必须为 "switch"（或 2 个选项的 "radio"），严禁使用 "checkbox"（"checkbox" 仅用于多选 array 字段）。
10. 系统人员与组织动态绑定（按语义判断，勿绑定固定字段名）：若字段在业务语义上需要自动带出或默认填充当前登录系统用户（且未要求静态选项），可配置 widgetType="select", dataType="string", defaultCurrentUser=true, apiUrl="/internalusers/getUserInfo"；若字段在业务语义上需要从系统全量用户中选择任意人员，可配置 widgetType="select", dataType="string", apiUrl="/internalusers/findAll"；若字段在业务语义上表示“申请部门 / 所属组织 / 归属部门”（需关联系统真实组织架构），可配置 widgetType="cascader", dataType="number", defaultCurrentOrg=true（默认带入当前人部门时开启）或 false, apiUrl="/orgManagement"（无需编造静态 options）。
11. 当 widgetType 为 select / radio / checkbox / cascader 且未配置 apiUrl 时，必须提供至少 1~2 个有效的 options（含 label、value），其中状态/分类等枚举类字段请为每个 option 配好 tagType（primary | success | warning | danger | info）并设置 "tag": true（cascader 无需开启 tag）。
12. span 只能取 6、8、12、24；textarea / richtext / upload 建议 span=24 且 showInTable=false，其余常规字段 span=12。
13. 文本格式校验（ruleType）：仅当 widgetType 为 "input" 且业务语义或用户需求明确要求格式限制（如手机号、固话、邮箱、身份证号、纯数字编码、金额小数、网址、统一社会信用代码）时，必须设置对应 ruleType；可用枚举值：${buildAiRuleTypesPromptGuide()}。未涉及格式限制时保持 "none" 或省略。`;

/**
 * 校验单批 fieldsIr 字段定义的合法性，返回错误消息列表
 */
export function validateFieldsIr(fieldsIr: any[]): string[] {
    const errors: string[] = [];
    if (!Array.isArray(fieldsIr) || fieldsIr.length === 0) {
        return ['fieldsIr 必须是非空数组'];
    }
    if (fieldsIr.length > 30) {
        errors.push('fieldsIr 字段数量不能超过 30 个');
    }

    const seenKeys = new Set<string>();
    fieldsIr.forEach((field, index) => {
        const prefix = `fieldsIr[${index}]`;
        if (!field || typeof field !== 'object') {
            errors.push(`${prefix} 必须是对象`);
            return;
        }
        const key = typeof field.key === 'string' ? field.key.trim() : '';
        if (!key) {
            errors.push(`${prefix}.key 不能为空`);
        } else if (!FIELD_KEY_REGEX.test(key)) {
            errors.push(`${prefix}.key (${key}) 必须以字母开头且仅包含字母、数字、下划线`);
        } else if (RESERVED_FIELD_KEYS.has(key)) {
            errors.push(`${prefix}.key (${key}) 为系统保留字段，禁止使用`);
        } else if (seenKeys.has(key)) {
            errors.push(`${prefix}.key (${key}) 存在重复`);
        } else {
            seenKeys.add(key);
        }

        if (typeof field.label !== 'string' || !field.label.trim()) {
            errors.push(`${prefix}.label 不能为空`);
        }

        if (!VALID_WIDGET_TYPES.includes(field.widgetType as FieldWidgetType)) {
            errors.push(`${prefix}.widgetType (${field.widgetType}) 不在允许范围 [${VALID_WIDGET_TYPES.join(', ')}]`);
        }

        if (!VALID_DATA_TYPES.includes(field.dataType as FieldDataType)) {
            errors.push(`${prefix}.dataType (${field.dataType}) 不在允许范围 [${VALID_DATA_TYPES.join(', ')}]`);
        }

        if (['select', 'radio', 'checkbox', 'cascader'].includes(field.widgetType)) {
            const hasApiUrl = typeof field.apiUrl === 'string' && field.apiUrl.trim().length > 0;
            const hasDictCode = typeof field.dictCode === 'string' && field.dictCode.trim().length > 0;
            if (!hasApiUrl && !hasDictCode && (!Array.isArray(field.options) || field.options.length === 0)) {
                errors.push(`${prefix} (${field.widgetType}) 未配置 apiUrl 或 dictCode 时必须提供至少一个 options 选项`);
            }
        }
    });

    return errors;
}

/**
 * 递归标准化选项树（兼容扁平选项与 cascader 多级 children 树）
 */
function normalizeOptionsTree(rawOpts: any[]): FieldOption[] | undefined {
    if (!Array.isArray(rawOpts) || rawOpts.length === 0) return undefined;

    const list: FieldOption[] = [];
    for (const opt of rawOpts) {
        if (!opt || typeof opt !== 'object' || opt.label === undefined || opt.value === undefined) {
            continue;
        }
        const normalizedOpt: FieldOption = {
            label: String(opt.label),
            value: opt.value,
            tagType: VALID_TAG_TYPES.includes(opt.tagType) ? (opt.tagType as TagType) : undefined,
        };
        if (Array.isArray(opt.children) && opt.children.length > 0) {
            const normalizedChildren = normalizeOptionsTree(opt.children);
            if (normalizedChildren && normalizedChildren.length > 0) {
                normalizedOpt.children = normalizedChildren;
            }
        }
        list.push(normalizedOpt);
    }

    return list.length > 0 ? list : undefined;
}

/**
 * 清洗并标准化字段元数据，确保前端 ProTable / SearchForm / DynamicForm 零异常消费
 */
export function normalizeFieldMetadata(raw: any): FieldMetadata {
    const widgetType: FieldWidgetType = VALID_WIDGET_TYPES.includes(raw.widgetType)
        ? raw.widgetType
        : 'input';
    const dataType: FieldDataType = VALID_DATA_TYPES.includes(raw.dataType)
        ? raw.dataType
        : inferDataType(widgetType);

    const isFullRow = widgetType === 'textarea' || widgetType === 'richtext' || widgetType === 'upload';
    const rawSpan = Number(raw.span);
    const span = [6, 8, 12, 24].includes(rawSpan) ? rawSpan : isFullRow ? 24 : 12;

    const options = normalizeOptionsTree(raw.options);

    const normalized: FieldMetadata = {
        key: String(raw.key).trim(),
        label: String(raw.label).trim(),
        dataType,
        widgetType,
        searchable: Boolean(raw.searchable),
        showInTable: raw.showInTable !== undefined ? Boolean(raw.showInTable) : !isFullRow,
        editable: raw.editable !== undefined ? Boolean(raw.editable) : true,
        required: Boolean(raw.required),
        placeholder:
            typeof raw.placeholder === 'string' && raw.placeholder.trim()
                ? raw.placeholder.trim()
                : buildDefaultPlaceholder(widgetType, String(raw.label).trim()),
        span,
    };

    if (options && options.length > 0) {
        normalized.options = options;
        normalized.tag =
            widgetType === 'cascader'
                ? false
                : raw.tag !== undefined
                  ? Boolean(raw.tag)
                  : options.some(o => Boolean(o.tagType));
    }
    if (typeof raw.width === 'number' && raw.width >= 60 && raw.width <= 600) {
        normalized.width = Math.round(raw.width);
    }
    if (raw.defaultValue !== undefined) {
        normalized.defaultValue = raw.defaultValue;
    }
    if (typeof raw.apiUrl === 'string' && raw.apiUrl.trim()) {
        normalized.apiUrl = raw.apiUrl.trim();
    }
    if (typeof raw.dictCode === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/.test(raw.dictCode.trim())) {
        normalized.dictCode = raw.dictCode.trim();
    }
    if (raw.defaultCurrentUser !== undefined) {
        normalized.defaultCurrentUser = Boolean(raw.defaultCurrentUser);
    }
    if (raw.defaultCurrentOrg !== undefined) {
        normalized.defaultCurrentOrg = Boolean(raw.defaultCurrentOrg);
    }
    const normalizedRuleType = normalizeRuleType(raw.ruleType);
    if (normalizedRuleType && widgetType === 'input') {
        normalized.ruleType = normalizedRuleType;
    }
    if (typeof raw.group === 'string' && raw.group.trim()) {
        normalized.group = raw.group.trim().slice(0, 40);
    }

    return normalized;
}

function inferDataType(widgetType: FieldWidgetType): FieldDataType {
    switch (widgetType) {
        case 'number':
        case 'slider':
            return 'number';
        case 'switch':
            return 'boolean';
        case 'date-picker':
            return 'date';
        case 'checkbox':
        case 'cascader':
        case 'upload':
            return 'array';
        case 'select':
        case 'radio':
            return 'enum';
        default:
            return 'string';
    }
}

function buildDefaultPlaceholder(widgetType: FieldWidgetType, label: string): string {
    if (['select', 'radio', 'checkbox', 'cascader', 'date-picker'].includes(widgetType)) {
        return `请选择${label}`;
    }
    return `请输入${label}`;
}

function sanitizePageCode(rawCode: unknown, existingCode?: string): string {
    const candidate = (existingCode || (typeof rawCode === 'string' ? rawCode : '')).trim();
    if (candidate && PAGE_CODE_REGEX.test(candidate)) {
        return candidate;
    }
    const cleaned = candidate.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^[^a-zA-Z]+/, '');
    if (cleaned.length >= 2 && PAGE_CODE_REGEX.test(cleaned)) {
        return cleaned.slice(0, 80);
    }
    return `module_${Date.now().toString(36)}`;
}

/**
 * 校验并提取 AI 生成的完整 CRUD Schema（剔除 useAgentLlm 注入的审计兜底属性）
 */
function validateAndNormalizeSchema(
    parsed: any,
    prompt: string,
    existingCode?: string,
): { valid: boolean; errors: string[]; schema?: GeneratedCrudSchema } {
    if (!parsed || typeof parsed !== 'object') {
        return { valid: false, errors: ['AI 输出不是合法的 JSON 对象'] };
    }

    const errors: string[] = [];
    if (typeof parsed.name !== 'string' || !parsed.name.trim()) {
        errors.push('缺少有效的模块名称 name');
    }

    const fieldErrors = validateFieldsIr(parsed.fieldsIr);
    errors.push(...fieldErrors);

    if (errors.length > 0) {
        return { valid: false, errors };
    }

    const moduleName = parsed.name.trim().slice(0, 100);
    const code = sanitizePageCode(parsed.code, existingCode);
    const fieldsIr = parsed.fieldsIr.map((f: any) => normalizeFieldMetadata(f));

    const rawTable = parsed.tableConfig && typeof parsed.tableConfig === 'object' ? parsed.tableConfig : {};
    const rawUi = parsed.uiConfig && typeof parsed.uiConfig === 'object' ? parsed.uiConfig : {};

    const schema: GeneratedCrudSchema = {
        code,
        name: moduleName,
        description:
            typeof parsed.description === 'string' && parsed.description.trim()
                ? parsed.description.trim()
                : prompt.trim().slice(0, 200),
        fieldsIr,
        tableConfig: {
            title: typeof rawTable.title === 'string' && rawTable.title.trim() ? rawTable.title.trim() : `${moduleName}列表`,
            pagination: rawTable.pagination !== undefined ? Boolean(rawTable.pagination) : true,
            showSelection: rawTable.showSelection !== undefined ? Boolean(rawTable.showSelection) : true,
            showIndex: rawTable.showIndex !== undefined ? Boolean(rawTable.showIndex) : true,
            operationWidth:
                typeof rawTable.operationWidth === 'number' && rawTable.operationWidth >= 100
                    ? rawTable.operationWidth
                    : 180,
        },
        uiConfig: {
            labelWidth: typeof rawUi.labelWidth === 'string' && rawUi.labelWidth.trim() ? rawUi.labelWidth : '100px',
            labelPosition: ['right', 'top', 'left'].includes(rawUi.labelPosition) ? rawUi.labelPosition : 'right',
            size: ['default', 'small', 'large'].includes(rawUi.size) ? rawUi.size : 'default',
            dialogWidth: typeof rawUi.dialogWidth === 'string' && rawUi.dialogWidth.trim() ? rawUi.dialogWidth : '680px',
            layoutMode: ['flat', 'card', 'tabs'].includes(rawUi.layoutMode) ? rawUi.layoutMode : 'flat',
        },
    };

    return { valid: true, errors: [], schema };
}

export interface IncrementalCrudContext {
    fieldsIr?: any[];
    name?: string;
    description?: string;
}

/**
 * 调用项目统一的 useAgentLlm 生成 CRUD 元数据 IR，包含增量微调、Schema 校验与最多 2 次自动修复重试
 */
export async function generateCrudSchemaWithAi(
    prompt: string,
    existingCode?: string,
    onThink?: (step: string, message: string) => void,
    currentContext?: IncrementalCrudContext,
): Promise<GeneratedCrudSchema> {
    const llm = useAgentLlm('低代码CRUD架构师');
    const maxRepairRetries = 2;

    const hasExistingFields = Array.isArray(currentContext?.fieldsIr) && currentContext!.fieldsIr!.length > 0;
    let userPrompt = '';

    if (hasExistingFields) {
        onThink?.('refining', '已载入现有字段模型，正在根据微调指令进行增量修改...');
        userPrompt = `你正在对一个已存在的低代码 CRUD 模块进行【增量微调】，请输出更新后的完整 JSON 对象：
当前模块名称：${currentContext?.name || '未命名模块'}
当前模块描述：${currentContext?.description || '无'}
${existingCode ? `当前模块编码 (必须保持不变): "${existingCode}"\n` : ''}当前 fieldsIr 字段模型 JSON：
${JSON.stringify(currentContext!.fieldsIr, null, 2)}

用户的增量修改要求：
「${prompt.trim()}」

增量修改规则（务必严格执行）：
1. 保留未提及的既有字段：对于用户未要求修改的字段，保持其 key、label、widgetType、dataType、options 等配置稳定不变。
2. 【例外与最高优先级】若用户的微调指令中显式指定或变更了某个字段的控件类型（widgetType）、格式校验（ruleType，例如“只能输入手机号 / 邮箱 / 身份证 / 金额”）或需求约束（例如将既有字段改为“文本域 / textarea”、“富文本 / richtext”、“单选 / radio”、“开关 / switch”、“下拉 / select”等），必须以用户本次指令为准，强制覆盖该既有字段原有的 widgetType 或 ruleType（并同步调整对应的 dataType、span、showInTable 等属性），严禁因“保留既有字段”而忽略用户的明确变更。
3. 仅按用户要求新增、修改或删除对应字段，并输出完整的模块 JSON。`;
    } else {
        userPrompt = `请根据以下业务需求设计完整 CRUD 模块：\n「${prompt.trim()}」`;
        if (existingCode) {
            userPrompt += `\n要求模块 code 固定为: "${existingCode}"`;
        }
    }

    let lastRawOutput = '';
    let lastErrors: string[] = [];

    for (let attempt = 0; attempt <= maxRepairRetries; attempt++) {
        const currentPrompt =
            attempt === 0
                ? userPrompt
                : `你上一次生成的 JSON 存在以下问题，请严格修复并重新输出完整合法的 JSON 对象（仅输出 JSON，不要解释）：\n错误列表：\n- ${lastErrors.join('\n- ')}\n\n原始需求：${prompt.trim()}\n上一次输出：\n${lastRawOutput.slice(0, 3000)}`;

        if (attempt > 0) {
            const retryMsg = `检测到模型输出校验未通过，正在进行第 ${attempt} 次自动修正 (${lastErrors[0]})...`;
            logger.warn(`[generateCrudSchemaWithAi] ${retryMsg}`);
            onThink?.('repairing', retryMsg);
        }

        lastRawOutput = await llm.callModelApi(SYSTEM_PROMPT, currentPrompt, {
            temperature: attempt === 0 ? 0.2 : 0.1,
            timeoutMs: 120000,
        });

        try {
            const parsed = llm.parseModelJson<Record<string, any>>(lastRawOutput);
            const check = validateAndNormalizeSchema(parsed, prompt, existingCode);
            if (check.valid && check.schema) {
                return check.schema;
            }
            lastErrors = check.errors;
        } catch (err: any) {
            lastErrors = [`JSON 语法解析失败: ${err?.message || '未知格式错误'}`];
        }
    }

    throw new Error(`AI 生成 CRUD 模型校验失败（已重试 ${maxRepairRetries} 次）: ${lastErrors.join('; ')}`);
}
