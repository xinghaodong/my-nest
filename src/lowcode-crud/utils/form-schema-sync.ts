import {
    FIELD_KEY_REGEX,
    FieldMetadata,
    FieldWidgetType,
    RESERVED_FIELD_KEYS,
} from '../interfaces/field-metadata.interface';
import { normalizeFieldMetadata } from '../lowcode-crud.ai';

const CONTAINER_TYPES = new Set(['grid', 'card', 'tabs', 'subform']);

const WIDGET_TYPE_ALIASES: Record<string, FieldWidgetType> = {
    input: 'input',
    text: 'input',
    number: 'number',
    textarea: 'textarea',
    select: 'select',
    radio: 'radio',
    checkbox: 'checkbox',
    switch: 'switch',
    'date-picker': 'date-picker',
    date: 'date-picker',
    datetime: 'date-picker',
    slider: 'slider',
    upload: 'upload',
    richtext: 'richtext',
    cascader: 'cascader',
};

const VALID_SPANS = new Set([6, 8, 12, 24]);

function collectTagTypeMap(options: any[] = [], map = new Map<string, string>()): Map<string, string> {
    if (!Array.isArray(options)) return map;
    for (const opt of options) {
        if (!opt || typeof opt !== 'object') continue;
        if (opt.value !== undefined && opt.tagType) {
            map.set(String(opt.value), String(opt.tagType));
        }
        if (Array.isArray(opt.children) && opt.children.length > 0) {
            collectTagTypeMap(opt.children, map);
        }
    }
    return map;
}

function mergeOptionsWithTagTypes(rawOptions: any[] = [], existingTagMap: Map<string, string>): any[] {
    if (!Array.isArray(rawOptions)) return [];
    return rawOptions.map(opt => {
        if (opt && typeof opt === 'object') {
            const val = opt.value !== undefined ? opt.value : String(opt.label ?? '');
            const tagType = opt.tagType || opt.type || existingTagMap.get(String(val));
            const next: Record<string, any> = {
                label: String(opt.label ?? val),
                value: val,
            };
            if (tagType) next.tagType = tagType;
            if (Array.isArray(opt.children) && opt.children.length > 0) {
                next.children = mergeOptionsWithTagTypes(opt.children, existingTagMap);
            }
            return next;
        }
        const tagType = existingTagMap.get(String(opt));
        return tagType ? { label: String(opt), value: opt, tagType } : { label: String(opt), value: opt };
    });
}

function resolveSyncedWidgetType(widget: any, fallbackType?: FieldWidgetType): FieldWidgetType {
    const raw = String(widget?.type || '').toLowerCase().trim();
    if (WIDGET_TYPE_ALIASES[raw]) return WIDGET_TYPE_ALIASES[raw];
    return fallbackType || 'input';
}

function normalizeSpan(rawSpan: any, fallbackSpan?: number): number {
    const num = Number(rawSpan);
    if (VALID_SPANS.has(num)) return num;
    if (fallbackSpan && VALID_SPANS.has(fallbackSpan)) return fallbackSpan;
    return 12;
}

function inferDefaultSearchable(widgetType: FieldWidgetType): boolean {
    return ['input', 'select', 'radio', 'date-picker', 'cascader'].includes(widgetType);
}

function inferDefaultShowInTable(widgetType: FieldWidgetType): boolean {
    return !['textarea', 'richtext', 'upload'].includes(widgetType);
}

export function inferLayoutModeFromSchema(
    formSchema: any[] = [],
    fallback: 'flat' | 'card' | 'tabs' = 'flat',
): 'flat' | 'card' | 'tabs' {
    if (!Array.isArray(formSchema) || formSchema.length === 0) return fallback;
    if (formSchema.some(item => item?.type === 'tabs')) return 'tabs';
    if (formSchema.some(item => item?.type === 'card')) return 'card';
    return 'flat';
}

interface WalkContext {
    span?: number;
    group?: string;
}

/**
 * 将 FormDesign 精修后的组件树（含 grid / card / tabs 容器）双向同步回 FieldMetadata[]：
 * - 已有字段保留 showInTable / searchable / tag / width / dataType 等表格与后台契约属性，并同步 label / placeholder / required / editable / options / group / span；
 * - 新增拖入字段自动生成合法 FieldMetadata，保证后端校验白名单与前端列表/搜索同步生效。
 */
export function syncFieldsIrFromFormSchema(
    formSchema: any[] = [],
    existingFieldsIr: FieldMetadata[] = [],
): FieldMetadata[] {
    if (!Array.isArray(formSchema) || formSchema.length === 0) {
        return Array.isArray(existingFieldsIr) ? existingFieldsIr : [];
    }

    const existingMap = new Map<string, FieldMetadata>();
    if (Array.isArray(existingFieldsIr)) {
        for (const f of existingFieldsIr) {
            if (f?.key) existingMap.set(f.key, f);
        }
    }

    const collected: FieldMetadata[] = [];
    const seenKeys = new Set<string>();

    const walkNodes = (nodes: any[], ctx: WalkContext = {}) => {
        if (!Array.isArray(nodes)) return;
        for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            const nodeType = String(node.type || '').toLowerCase();

            if (nodeType === 'grid' && node.slots && typeof node.slots === 'object') {
                const columns = Array.isArray(node.props?.columns) ? node.props.columns : [];
                if (columns.length > 0) {
                    for (const col of columns) {
                        const slotKey = col?.slot;
                        if (slotKey && Array.isArray(node.slots[slotKey])) {
                            walkNodes(node.slots[slotKey], {
                                ...ctx,
                                span: col.span ?? ctx.span,
                            });
                        }
                    }
                } else {
                    for (const slotList of Object.values(node.slots)) {
                        if (Array.isArray(slotList)) walkNodes(slotList, ctx);
                    }
                }
                continue;
            }

            if (nodeType === 'card' && node.slots && typeof node.slots === 'object') {
                const groupTitle = String(node.props?.title || '').trim() || ctx.group;
                walkNodes(node.slots.default || [], { ...ctx, group: groupTitle });
                continue;
            }

            if (nodeType === 'tabs' && node.slots && typeof node.slots === 'object') {
                const panes = Array.isArray(node.props?.panes) ? node.props.panes : [];
                for (const pane of panes) {
                    const slotKey = pane?.slot;
                    const paneTitle = String(pane?.label || '').trim() || ctx.group;
                    if (slotKey && Array.isArray(node.slots[slotKey])) {
                        walkNodes(node.slots[slotKey], { ...ctx, group: paneTitle });
                    }
                }
                continue;
            }

            if (CONTAINER_TYPES.has(nodeType)) {
                continue;
            }

            const rawKey = typeof node.id === 'string' ? node.id.trim() : '';
            if (!rawKey || !FIELD_KEY_REGEX.test(rawKey) || RESERVED_FIELD_KEYS.has(rawKey) || seenKeys.has(rawKey)) {
                continue;
            }
            seenKeys.add(rawKey);

            const prev = existingMap.get(rawKey);
            const props = node.props && typeof node.props === 'object' ? node.props : {};
            const widgetType = resolveSyncedWidgetType(node, prev?.widgetType);
            const isFullRow = widgetType === 'textarea' || widgetType === 'richtext' || widgetType === 'upload';
            const resolvedLabel = String(props.label || prev?.label || rawKey).trim() || rawKey;

            let nextOptions = prev?.options;
            if (['select', 'radio', 'checkbox', 'cascader'].includes(widgetType) && Array.isArray(props.options)) {
                const tagMap = collectTagTypeMap(prev?.options);
                nextOptions = mergeOptionsWithTagTypes(props.options, tagMap);
            }

            const mergedRaw: Record<string, any> = {
                ...(prev || {}),
                key: rawKey,
                label: resolvedLabel,
                widgetType,
                dataType: prev && prev.widgetType === widgetType ? prev.dataType : undefined,
                searchable: prev ? prev.searchable : inferDefaultSearchable(widgetType),
                showInTable: prev ? prev.showInTable : inferDefaultShowInTable(widgetType),
                editable: props.disabled === true ? false : true,
                required: Boolean(props.required),
                placeholder:
                    typeof props.placeholder === 'string' && props.placeholder.trim()
                        ? props.placeholder.trim()
                        : prev?.placeholder,
                span: isFullRow ? 24 : normalizeSpan(ctx.span, prev?.span),
                options: nextOptions,
                apiUrl: typeof props.apiUrl === 'string' ? props.apiUrl.trim() || undefined : prev?.apiUrl,
                dictCode: typeof props.dictCode === 'string' ? props.dictCode.trim() || undefined : prev?.dictCode,
                defaultCurrentUser:
                    props.defaultCurrentUser !== undefined
                        ? Boolean(props.defaultCurrentUser)
                        : prev?.defaultCurrentUser,
                defaultCurrentOrg:
                    props.defaultCurrentOrg !== undefined
                        ? Boolean(props.defaultCurrentOrg)
                        : prev?.defaultCurrentOrg,
                ruleType:
                    typeof props.ruleType === 'string' && props.ruleType.trim()
                        ? props.ruleType.trim()
                        : prev?.ruleType,
                group: ctx.group || prev?.group,
            };

            if (widgetType === 'date-picker' && props.type === 'datetime') {
                mergedRaw.dataType = 'datetime';
            } else if (
                widgetType === 'cascader' &&
                (mergedRaw.defaultCurrentOrg || String(mergedRaw.apiUrl || '').includes('/orgManagement')) &&
                props.props?.emitPath === false
            ) {
                mergedRaw.dataType = 'number';
            }

            collected.push(normalizeFieldMetadata(mergedRaw));
        }
    };

    walkNodes(formSchema);
    return collected.length > 0 ? collected : Array.isArray(existingFieldsIr) ? existingFieldsIr : [];
}
