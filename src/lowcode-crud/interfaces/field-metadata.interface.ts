export type FieldDataType = 'string' | 'number' | 'boolean' | 'date' | 'datetime' | 'array' | 'enum';

export type FieldWidgetType =
    | 'input'
    | 'number'
    | 'textarea'
    | 'select'
    | 'radio'
    | 'checkbox'
    | 'switch'
    | 'date-picker'
    | 'cascader'
    | 'slider'
    | 'upload'
    | 'richtext';

export type TagType = 'primary' | 'success' | 'warning' | 'danger' | 'info';

export interface FieldOption {
    label: string;
    value: string | number | boolean;
    tagType?: TagType;
    children?: FieldOption[];
}

export interface FieldMetadata {
    key: string;
    label: string;
    dataType: FieldDataType;
    widgetType: FieldWidgetType;
    searchable: boolean;
    showInTable: boolean;
    editable: boolean;
    required: boolean;
    options?: FieldOption[];
    placeholder?: string;
    span: number;
    tag?: boolean;
    width?: number;
    defaultValue?: any;
    apiUrl?: string;
    dictCode?: string;
    defaultCurrentUser?: boolean;
    defaultCurrentOrg?: boolean;
    ruleType?: string;
    group?: string;
}

export type TableVisibilityMode = 'rbac' | 'public_readonly';

export interface TableConfig {
    title: string;
    pagination: boolean;
    showSelection: boolean;
    showIndex: boolean;
    operationWidth: number;
    visibilityMode?: TableVisibilityMode;
}

export type FormLayoutMode = 'flat' | 'card' | 'tabs';

export interface UiConfig {
    labelWidth: string;
    labelPosition: 'right' | 'top' | 'left';
    size: 'default' | 'small' | 'large';
    dialogWidth: string;
    layoutMode?: FormLayoutMode;
}

export interface GeneratedCrudSchema {
    code: string;
    name: string;
    description: string;
    fieldsIr: FieldMetadata[];
    tableConfig: TableConfig;
    uiConfig: UiConfig;
}

export const VALID_DATA_TYPES: readonly FieldDataType[] = [
    'string',
    'number',
    'boolean',
    'date',
    'datetime',
    'array',
    'enum',
] as const;

export const VALID_WIDGET_TYPES: readonly FieldWidgetType[] = [
    'input',
    'number',
    'textarea',
    'select',
    'radio',
    'checkbox',
    'switch',
    'date-picker',
    'cascader',
    'slider',
    'upload',
    'richtext',
] as const;

export const VALID_TAG_TYPES: readonly TagType[] = ['primary', 'success', 'warning', 'danger', 'info'] as const;

export const FIELD_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

export const PAGE_CODE_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]{1,99}$/;

export const RESERVED_FIELD_KEYS = new Set([
    'id',
    'pageId',
    'pageCode',
    'created_at',
    'updated_at',
    'createdBy',
    'data',
]);
