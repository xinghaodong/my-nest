jest.mock('../menus/menus.service', () => ({ MenusService: class {} }));
jest.mock('../menus/entities/menu.entity', () => ({ Menu: class {} }));
jest.mock('../form-design/entities/form-design.entity', () => ({ FormDesign: class FormDesign {} }));
jest.mock('../logic-flow/entities/approval-instance.entity', () => ({ ApprovalInstance: class ApprovalInstance {} }));
jest.mock('../logic-flow/logic-flow.service', () => ({ LogicFlowService: class LogicFlowService {} }));

import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { LowcodeCrudService } from './lowcode-crud.service';
import { generateCrudSchemaWithAi, validateFieldsIr } from './lowcode-crud.ai';
import { inferLayoutModeFromSchema, syncFieldsIrFromFormSchema } from './utils/form-schema-sync';
import * as useAgentLlmModule from '../agent-flow/core/use-agent-llm';
import { FormDesign } from '../form-design/entities/form-design.entity';
import { ApprovalInstance } from '../logic-flow/entities/approval-instance.entity';
import { CrudPage } from './entities/crud-page.entity';
import { BatchDeleteRecordDto, GenerateCrudDto, SaveCrudPageDto } from './dto/lowcode-crud.dto';

describe('LowcodeCrudModule', () => {
    describe('validateFieldsIr', () => {
        it('rejects SQL injection / invalid field keys and reserved keys', () => {
            const errors = validateFieldsIr([
                { key: "name' OR 1=1--", label: '名称', dataType: 'string', widgetType: 'input' },
                { key: 'id', label: 'ID', dataType: 'number', widgetType: 'number' },
                { key: 'status', label: '状态', dataType: 'enum', widgetType: 'select', options: [] },
            ]);
            expect(errors.length).toBeGreaterThanOrEqual(3);
        });

        it('accepts valid FieldMetadata IR definitions including apiUrl-backed select without static options', () => {
            const errors = validateFieldsIr([
                { key: 'assetName', label: '资产名称', dataType: 'string', widgetType: 'input' },
                {
                    key: 'status',
                    label: '状态',
                    dataType: 'enum',
                    widgetType: 'select',
                    options: [{ label: '正常', value: 'active', tagType: 'success' }],
                },
                {
                    key: 'inspectorId',
                    label: '巡检人',
                    dataType: 'string',
                    widgetType: 'select',
                    apiUrl: '/internalusers/getUserInfo',
                    defaultCurrentUser: true,
                },
            ]);
            expect(errors).toEqual([]);
        });
    });

    describe('generateCrudSchemaWithAi', () => {
        afterEach(() => {
            jest.restoreAllMocks();
        });

        it('retries up to 2 times when LLM output fails schema validation and strips useAgentLlm audit fields', async () => {
            const callModelApi = jest
                .fn()
                .mockResolvedValueOnce('{"name":"资产管理","fieldsIr":[{"key":"1bad","label":"坏字段","dataType":"string","widgetType":"input"}]}')
                .mockResolvedValueOnce(
                    JSON.stringify({
                        code: 'asset_ledger',
                        name: '固定资产台账',
                        description: '管理企业固定资产',
                        fieldsIr: [
                            {
                                key: 'assetName',
                                label: '资产名称',
                                dataType: 'string',
                                widgetType: 'input',
                                searchable: true,
                                showInTable: true,
                                editable: true,
                                required: true,
                                span: 12,
                            },
                            {
                                key: 'status',
                                label: '状态',
                                dataType: 'enum',
                                widgetType: 'select',
                                searchable: true,
                                showInTable: true,
                                editable: true,
                                required: true,
                                options: [
                                    { label: '在用', value: 'in_use', tagType: 'success' },
                                    { label: '闲置', value: 'idle', tagType: 'info' },
                                ],
                                span: 12,
                            },
                        ],
                    }),
                );

            jest.spyOn(useAgentLlmModule, 'useAgentLlm').mockImplementation(
                () =>
                    ({
                        callModelApi,
                        parseModelJson: (raw: string) => {
                            const parsed = JSON.parse(raw);
                            parsed.anomalyList = [];
                            parsed.complianceScore = 95;
                            return parsed;
                        },
                        cleanJsonOutput: (raw: string) => raw,
                        callZhipuDirect: jest.fn(),
                        callOllamaDirect: jest.fn(),
                        getOllamaBaseUrl: jest.fn(),
                    }) as any,
            );

            const thinks: string[] = [];
            const result = await generateCrudSchemaWithAi('生成一个固定资产台账', undefined, (step, msg) => {
                thinks.push(`${step}:${msg}`);
            });

            expect(callModelApi).toHaveBeenCalledTimes(2);
            expect(thinks.length).toBe(1);
            expect(result.code).toBe('asset_ledger');
            expect(result.fieldsIr).toHaveLength(2);
            expect((result as any).anomalyList).toBeUndefined();
            expect((result as any).complianceScore).toBeUndefined();
        });

        it('builds incremental refinement prompt and preserves apiUrl/defaultCurrentUser metadata', async () => {
            const callModelApi = jest.fn().mockResolvedValueOnce(
                JSON.stringify({
                    code: 'asset_ledger',
                    name: '固定资产台账',
                    description: '管理企业固定资产与巡检人',
                    fieldsIr: [
                        {
                            key: 'assetName',
                            label: '资产名称',
                            dataType: 'string',
                            widgetType: 'input',
                            searchable: true,
                            showInTable: true,
                            editable: true,
                            required: true,
                            span: 12,
                        },
                        {
                            key: 'inspectorId',
                            label: '巡检人',
                            dataType: 'string',
                            widgetType: 'select',
                            searchable: true,
                            showInTable: true,
                            editable: true,
                            required: true,
                            apiUrl: '/internalusers/getUserInfo',
                            defaultCurrentUser: true,
                            span: 12,
                        },
                    ],
                }),
            );

            jest.spyOn(useAgentLlmModule, 'useAgentLlm').mockImplementation(
                () =>
                    ({
                        callModelApi,
                        parseModelJson: (raw: string) => JSON.parse(raw),
                        cleanJsonOutput: (raw: string) => raw,
                        callZhipuDirect: jest.fn(),
                        callOllamaDirect: jest.fn(),
                        getOllamaBaseUrl: jest.fn(),
                    }) as any,
            );

            const thinks: string[] = [];
            const result = await generateCrudSchemaWithAi(
                '增加一个巡检人字段，默认当前登录人',
                'asset_ledger',
                (step, msg) => thinks.push(`${step}:${msg}`),
                {
                    name: '固定资产台账',
                    description: '管理企业固定资产',
                    fieldsIr: [{ key: 'assetName', label: '资产名称', dataType: 'string', widgetType: 'input' }],
                },
            );

            expect(thinks[0]).toContain('refining:');
            const sentSystemPrompt = callModelApi.mock.calls[0][0];
            const sentUserPrompt = callModelApi.mock.calls[0][1];
            expect(sentSystemPrompt).not.toContain('故障详情');
            expect(sentSystemPrompt).not.toContain('处理方案');
            expect(sentSystemPrompt).not.toContain('富文本说明');
            expect(sentSystemPrompt).toContain('最高优先级');
            expect(sentSystemPrompt).toContain('textarea');
            expect(sentSystemPrompt).toContain('richtext');
            expect(sentUserPrompt).toContain('增量微调');
            expect(sentUserPrompt).toContain('覆盖');
            expect(sentUserPrompt).toContain('assetName');
            expect(result.fieldsIr[1].apiUrl).toBe('/internalusers/getUserInfo');
            expect(result.fieldsIr[1].defaultCurrentUser).toBe(true);
        });
    });

    describe('LowcodeCrudService FormDesign sync & delete guard', () => {
        it('syncs linked FormDesign inside savePage transaction and stores formDesignId', async () => {
            const savedObjects: Array<{ entity: any; payload: any }> = [];
            const mockManager = {
                findOne: jest.fn().mockResolvedValue(null),
                create: jest.fn((_entity, data) => ({ ...data })),
                save: jest.fn(async (entity, payload) => {
                    savedObjects.push({ entity, payload });
                    if (entity === FormDesign) {
                        return { ...payload, id: 88 };
                    }
                    return { ...payload, id: 12 };
                }),
            };
            const service = new LowcodeCrudService(
                {} as any,
                {} as any,
                {} as any,
                {} as any,
                { transaction: jest.fn(cb => cb(mockManager)) } as any,
            );

            const saved = await service.savePage({
                code: 'inspection_log',
                name: '设备巡检记录',
                fieldsIr: [
                    {
                        key: 'deviceName',
                        label: '设备名称',
                        dataType: 'string',
                        widgetType: 'input',
                        searchable: true,
                        showInTable: true,
                        editable: true,
                        required: true,
                        span: 12,
                    },
                ],
                formSchema: [{ id: 'deviceName', type: 'input' }],
                uiConfig: { labelWidth: '120px', labelPosition: 'top', size: 'default' },
            });

            expect(saved.id).toBe(12);
            expect(saved.formDesignId).toBe(88);
            const formSave = savedObjects.find(s => s.entity === FormDesign);
            expect(formSave?.payload.ui_config).toEqual({
                name: '设备巡检记录',
                labelWidth: 120,
                labelPosition: 'top',
                size: 'default',
                layoutMode: 'flat',
            });
            expect(formSave?.payload.schema).toBe('[{"id":"deviceName","type":"input"}]');
            const crudSave = savedObjects.find(s => s.entity === CrudPage);
            expect(crudSave?.payload.formDesignId).toBe(88);
        });

        it('preserves FormDesign on deletePage when referenced by ApprovalInstance, and deletes when unreferenced', async () => {
            const deleteCalls: any[] = [];
            const mockManagerWithRef = {
                delete: jest.fn(async (entity, cond) => deleteCalls.push({ entity, cond })),
                count: jest.fn().mockResolvedValue(2),
            };
            const serviceWithRef = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue({ id: 5, code: 'p1', formDesignId: 77 }) } as any,
                {} as any,
                {} as any,
                {} as any,
                { transaction: jest.fn(cb => cb(mockManagerWithRef)) } as any,
            );
            await serviceWithRef.deletePage({ id: 5 });
            expect(mockManagerWithRef.count).toHaveBeenCalledWith(ApprovalInstance, { where: { formId: 77 } });
            expect(deleteCalls.some(c => c.entity === FormDesign)).toBe(false);

            const deleteCallsNoRef: any[] = [];
            const mockManagerNoRef = {
                delete: jest.fn(async (entity, cond) => deleteCallsNoRef.push({ entity, cond })),
                count: jest.fn().mockResolvedValue(0),
            };
            const serviceNoRef = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue({ id: 6, code: 'p2', formDesignId: 78 }) } as any,
                {} as any,
                {} as any,
                {} as any,
                { transaction: jest.fn(cb => cb(mockManagerNoRef)) } as any,
            );
            await serviceNoRef.deletePage({ id: 6 });
            expect(deleteCallsNoRef.some(c => c.entity === FormDesign && c.cond.id === 78)).toBe(true);
        });
    });

    describe('LowcodeCrudService records whitelist & parameterization', () => {
        const mockPage = {
            id: 1,
            code: 'asset_ledger',
            name: '固定资产台账',
            fieldsIr: [
                {
                    key: 'assetName',
                    label: '资产名称',
                    dataType: 'string' as const,
                    widgetType: 'input' as const,
                    searchable: true,
                    showInTable: true,
                    editable: true,
                    required: true,
                    span: 12,
                },
                {
                    key: 'amount',
                    label: '金额',
                    dataType: 'number' as const,
                    widgetType: 'number' as const,
                    searchable: true,
                    showInTable: true,
                    editable: true,
                    required: false,
                    span: 12,
                },
            ],
        };

        it('ignores non-whitelisted filter keys and uses parameterized JSON_EXTRACT paths', async () => {
            const qbCalls: Array<{ sql: string; params: Record<string, any> }> = [];
            const mockQb = {
                where: jest.fn().mockReturnThis(),
                andWhere: jest.fn((sql: string, params: Record<string, any>) => {
                    qbCalls.push({ sql, params });
                    return mockQb;
                }),
                orderBy: jest.fn().mockReturnThis(),
                skip: jest.fn().mockReturnThis(),
                take: jest.fn().mockReturnThis(),
                getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
            };

            const service = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue(mockPage) } as any,
                { createQueryBuilder: jest.fn().mockReturnValue(mockQb) } as any,
                {} as any,
                {} as any,
                {} as any,
            );

            await service.listRecords({
                pageCode: 'asset_ledger',
                pageNum: 1,
                pageSize: 10,
                assetName: 'MacBook',
                "evilKey' OR 1=1--": 'hack',
                filters: {
                    "anotherBad'": 'inject',
                    amount: { min: 100, max: 5000 },
                },
            });

            const allSql = qbCalls.map(c => c.sql).join('\n');
            expect(allSql).not.toContain('evilKey');
            expect(allSql).not.toContain('anotherBad');
            expect(allSql).not.toContain('MacBook');
            expect(allSql).not.toContain('assetName');
            expect(allSql).toContain('JSON_EXTRACT(record.data, :fPath_0)');
            expect(qbCalls.some(c => c.params?.fPath_0 === '$.assetName' && c.params?.fVal_0 === '%MacBook%')).toBe(true);
            expect(qbCalls.some(c => c.params?.fPath_1 === '$.amount' && c.params?.fVal_1_min === 100)).toBe(true);
        });

        it('enforces required fields and drops unknown keys on createRecord', async () => {
            const savedPayloads: any[] = [];
            const service = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue(mockPage) } as any,
                {
                    create: jest.fn(obj => obj),
                    save: jest.fn(async obj => {
                        savedPayloads.push(obj);
                        return { ...obj, id: 10, created_at: new Date(), updated_at: new Date() };
                    }),
                } as any,
                {} as any,
                {} as any,
                {} as any,
            );

            await expect(
                service.createRecord({ pageCode: 'asset_ledger', data: { amount: 100 } }, 'admin'),
            ).rejects.toThrow(BadRequestException);

            const created = await service.createRecord(
                { pageCode: 'asset_ledger', data: { assetName: 'ThinkPad', amount: '6999', extraEvil: 'ignored' } },
                'admin',
            );
            expect(savedPayloads[0].data).toEqual({ assetName: 'ThinkPad', amount: 6999 });
            expect(created.id).toBe(10);
            expect(created.assetName).toBe('ThinkPad');
        });
    });

    describe('ValidationPipe transformation (enableImplicitConversion: true) & formSchema guard', () => {
        const pipe = new ValidationPipe({
            transform: true,
            whitelist: false,
            forbidNonWhitelisted: false,
            transformOptions: {
                enableImplicitConversion: true,
                exposeUnsetFields: false,
            },
        });

        it('preserves nested fieldsIr and formSchema objects in SaveCrudPageDto without turning them into []', async () => {
            const payload = {
                code: 'device_inspection',
                name: '设备巡检',
                fieldsIr: [
                    {
                        key: 'deviceName',
                        label: '设备名称',
                        dataType: 'string',
                        widgetType: 'input',
                        searchable: true,
                        showInTable: true,
                        editable: true,
                        required: true,
                        span: 12,
                        options: [{ label: '正常', value: 'ok', tagType: 'success' }],
                    },
                ],
                formSchema: [
                    {
                        id: 'grid_row_0',
                        type: 'grid',
                        isContainer: true,
                        props: { gutter: 20, columns: [{ span: 12, slot: 'col_0' }] },
                        slots: {
                            col_0: [
                                {
                                    id: 'deviceName',
                                    type: 'input',
                                    component: 'el-input',
                                    props: { label: '设备名称', placeholder: '请输入设备名称', required: true },
                                },
                            ],
                        },
                    },
                ],
            };

            const transformed = await pipe.transform(payload, { type: 'body', metatype: SaveCrudPageDto });
            expect(Array.isArray(transformed.fieldsIr)).toBe(true);
            expect(Array.isArray(transformed.fieldsIr[0])).toBe(false);
            expect(transformed.fieldsIr[0].key).toBe('deviceName');
            expect(transformed.fieldsIr[0].options[0].tagType).toBe('success');

            expect(Array.isArray(transformed.formSchema)).toBe(true);
            expect(Array.isArray(transformed.formSchema[0])).toBe(false);
            expect(transformed.formSchema[0].id).toBe('grid_row_0');
            expect(transformed.formSchema[0].slots.col_0[0].props.placeholder).toBe('请输入设备名称');
        });

        it('preserves currentFieldsIr in GenerateCrudDto and converts ids to numbers in BatchDeleteRecordDto', async () => {
            const genPayload = {
                prompt: '增加备注字段',
                currentFieldsIr: [
                    {
                        key: 'title',
                        label: '标题',
                        dataType: 'string',
                        widgetType: 'input',
                        searchable: true,
                        showInTable: true,
                        editable: true,
                        required: true,
                        span: 12,
                    },
                ],
            };
            const genDto = await pipe.transform(genPayload, { type: 'body', metatype: GenerateCrudDto });
            expect(Array.isArray(genDto.currentFieldsIr[0])).toBe(false);
            expect(genDto.currentFieldsIr[0].key).toBe('title');

            const delDto = await pipe.transform(
                { ids: ['1', '2', 3], pageCode: 'device_inspection' },
                { type: 'body', metatype: BatchDeleteRecordDto },
            );
            expect(delDto.ids).toEqual([1, 2, 3]);
        });

        it('rejects corrupted array elements (e.g. [[], []]) in savePage formSchema', async () => {
            const service = new LowcodeCrudService(
                {} as any,
                {} as any,
                {} as any,
                {} as any,
                { transaction: jest.fn() } as any,
            );

            await expect(
                service.savePage({
                    code: 'corrupted_page',
                    name: '损坏测试',
                    fieldsIr: [
                        {
                            key: 'title',
                            label: '标题',
                            dataType: 'string',
                            widgetType: 'input',
                            searchable: true,
                            showInTable: true,
                            editable: true,
                            required: true,
                            span: 12,
                        },
                    ],
                    formSchema: [[], []] as any,
                }),
            ).rejects.toThrow(BadRequestException);
        });
    });

    describe('cascader & card/tabs layout IR support', () => {
        it('preserves nested cascader options tree, group, and layoutMode through normalizeFieldMetadata & ValidationPipe', async () => {
            const pipe = new ValidationPipe({
                transform: true,
                whitelist: false,
                forbidNonWhitelisted: false,
                transformOptions: {
                    enableImplicitConversion: true,
                    exposeUnsetFields: false,
                },
            });

            const payload = {
                code: 'region_ticket',
                name: '区域工单',
                uiConfig: {
                    labelWidth: '100px',
                    labelPosition: 'right',
                    size: 'default',
                    dialogWidth: '720px',
                    layoutMode: 'card',
                },
                fieldsIr: [
                    {
                        key: 'region',
                        label: '所属区域',
                        dataType: 'array',
                        widgetType: 'cascader',
                        searchable: true,
                        showInTable: true,
                        editable: true,
                        required: true,
                        span: 12,
                        group: '基础信息',
                        options: [
                            {
                                label: '浙江省',
                                value: 'zhejiang',
                                children: [{ label: '杭州市', value: 'hangzhou' }],
                            },
                        ],
                    },
                ],
            };

            const dto = await pipe.transform(payload, { type: 'body', metatype: SaveCrudPageDto });
            expect(dto.fieldsIr[0].widgetType).toBe('cascader');
            expect(dto.fieldsIr[0].group).toBe('基础信息');
            expect(dto.fieldsIr[0].options?.[0]?.children?.[0]?.value).toBe('hangzhou');
            expect(dto.uiConfig?.layoutMode).toBe('card');
        });
    });

    describe('syncFieldsIrFromFormSchema (FormDesign two-way sync)', () => {
        it('syncs updated props, card/tabs groups, spans, and newly added widgets back to fieldsIr', () => {
            const existingFields = [
                {
                    key: 'title',
                    label: '任务标题',
                    dataType: 'string' as const,
                    widgetType: 'input' as const,
                    searchable: true,
                    showInTable: true,
                    editable: true,
                    required: true,
                    placeholder: '请输入任务标题',
                    span: 12,
                },
                {
                    key: 'priority',
                    label: '优先级',
                    dataType: 'enum' as const,
                    widgetType: 'select' as const,
                    searchable: true,
                    showInTable: true,
                    editable: true,
                    required: false,
                    span: 12,
                    tag: true,
                    options: [{ label: '高', value: 'high', tagType: 'danger' as const }],
                },
            ];

            const editedFormSchema = [
                {
                    id: 'tabs_main',
                    type: 'tabs',
                    props: { panes: [{ label: '核心信息', slot: 'tab_0' }] },
                    slots: {
                        tab_0: [
                            {
                                id: 'grid_row_0',
                                type: 'grid',
                                props: { columns: [{ span: 8, slot: 'col_0' }, { span: 16, slot: 'col_1' }] },
                                slots: {
                                    col_0: [
                                        {
                                            id: 'title',
                                            type: 'input',
                                            props: { label: '工单标题(精修)', required: false, placeholder: '新提示' },
                                        },
                                    ],
                                    col_1: [
                                        {
                                            id: 'priority',
                                            type: 'select',
                                            props: {
                                                label: '优先级',
                                                required: true,
                                                options: [
                                                    { label: '高', value: 'high' },
                                                    { label: '低', value: 'low' },
                                                ],
                                            },
                                        },
                                    ],
                                },
                            },
                            {
                                id: 'remarkNote',
                                type: 'textarea',
                                props: { label: '精修新增备注', required: false },
                            },
                        ],
                    },
                },
            ];

            const synced = syncFieldsIrFromFormSchema(editedFormSchema, existingFields);
            expect(inferLayoutModeFromSchema(editedFormSchema)).toBe('tabs');
            expect(synced).toHaveLength(3);

            const titleField = synced.find(f => f.key === 'title')!;
            expect(titleField.label).toBe('工单标题(精修)');
            expect(titleField.required).toBe(false);
            expect(titleField.placeholder).toBe('新提示');
            expect(titleField.span).toBe(8);
            expect(titleField.group).toBe('核心信息');
            expect(titleField.searchable).toBe(true);
            expect(titleField.showInTable).toBe(true);

            const priorityField = synced.find(f => f.key === 'priority')!;
            expect(priorityField.required).toBe(true);
            expect(priorityField.options?.[0]?.tagType).toBe('danger');
            expect(priorityField.options?.[1]?.value).toBe('low');

            const newNote = synced.find(f => f.key === 'remarkNote')!;
            expect(newNote.widgetType).toBe('textarea');
            expect(newNote.showInTable).toBe(false);
            expect(newNote.span).toBe(24);
            expect(newNote.group).toBe('核心信息');
        });
    });

    describe('list/detail projection, disabled status guard & module permission', () => {
        it('projects only summary fields + menuPublished in listPages (omits fieldsIr/formSchema)', async () => {
            const mockQb = {
                select: jest.fn().mockReturnThis(),
                andWhere: jest.fn().mockReturnThis(),
                orderBy: jest.fn().mockReturnThis(),
                skip: jest.fn().mockReturnThis(),
                take: jest.fn().mockReturnThis(),
                getManyAndCount: jest.fn().mockResolvedValue([
                    [
                        {
                            id: 1,
                            code: 'asset_ledger',
                            name: '资产台账',
                            description: 'desc',
                            formDesignId: 10,
                            status: '1',
                            createdBy: 'admin',
                            fieldsIr: [{ key: 'big' }],
                            formSchema: [{ id: 'big' }],
                        },
                    ],
                    1,
                ]),
            };

            const service = new LowcodeCrudService(
                { createQueryBuilder: jest.fn().mockReturnValue(mockQb) } as any,
                {} as any,
                { find: jest.fn().mockResolvedValue([{ id: 9, code: 'lowcode_asset_ledger' }]) } as any,
                {} as any,
                {} as any,
            );

            const res = await service.listPages({ page: 1, pageSize: 10 });
            expect(mockQb.select).toHaveBeenCalled();
            expect(res.list[0].menuPublished).toBe(true);
            expect((res.list[0] as any).fieldsIr).toBeUndefined();
            expect((res.list[0] as any).formSchema).toBeUndefined();
        });

        it('projects showInTable fields in listRecords and returns full data in getRecordDetail', async () => {
            const pageWithRichText = {
                id: 1,
                code: 'ticket',
                name: '工单',
                status: '1',
                fieldsIr: [
                    { key: 'title', label: '标题', dataType: 'string', widgetType: 'input', showInTable: true },
                    { key: 'detailHtml', label: '详情', dataType: 'string', widgetType: 'richtext', showInTable: false },
                ],
            };
            const recordRow = {
                id: 55,
                pageId: 1,
                pageCode: 'ticket',
                data: { title: '故障1', detailHtml: '<p>超长富文本</p>' },
                createdBy: 'alice',
                created_at: new Date(),
                updated_at: new Date(),
            };
            const mockQb = {
                where: jest.fn().mockReturnThis(),
                andWhere: jest.fn().mockReturnThis(),
                orderBy: jest.fn().mockReturnThis(),
                skip: jest.fn().mockReturnThis(),
                take: jest.fn().mockReturnThis(),
                getManyAndCount: jest.fn().mockResolvedValue([[recordRow], 1]),
            };

            const service = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue(pageWithRichText) } as any,
                {
                    createQueryBuilder: jest.fn().mockReturnValue(mockQb),
                    findOne: jest.fn().mockResolvedValue(recordRow),
                } as any,
                {} as any,
                {} as any,
                {} as any,
            );

            const listRes = await service.listRecords({ pageCode: 'ticket', page: 1, pageSize: 10 });
            expect(listRes.list[0].title).toBe('故障1');
            expect(listRes.list[0].detailHtml).toBeUndefined();
            expect(listRes.list[0].data).toBeUndefined();

            const detailRes = await service.getRecordDetail({ id: 55, pageCode: 'ticket' });
            expect(detailRes.title).toBe('故障1');
            expect(detailRes.detailHtml).toBe('<p>超长富文本</p>');
            expect(detailRes.data).toEqual({ title: '故障1', detailHtml: '<p>超长富文本</p>' });
        });

        it('blocks createRecord when CrudPage status is disabled ("0")', async () => {
            const disabledPage = {
                id: 2,
                code: 'disabled_mod',
                name: '停用模块',
                status: '0',
                fieldsIr: [{ key: 'title', label: '标题', dataType: 'string', widgetType: 'input', required: true }],
            };
            const service = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue(disabledPage) } as any,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
            );

            await expect(
                service.createRecord({ pageCode: 'disabled_mod', data: { title: 'x' } }, 'alice'),
            ).rejects.toThrow(BadRequestException);
        });

        it('prevents non-owner non-superadmin from deleting another user module, while allowing superadmin', async () => {
            const ownerPage = { id: 9, code: 'alice_mod', name: 'Alice模块', createdBy: 'alice' };
            const serviceNonAdmin = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue(ownerPage) } as any,
                {} as any,
                {} as any,
                {} as any,
                {
                    getRepository: jest.fn().mockReturnValue({
                        findOne: jest.fn().mockResolvedValue({ id: 2, roles: [{ name: '普通员工' }] }),
                    }),
                } as any,
            );

            await expect(
                serviceNonAdmin.deletePage({ id: 9 }, { userId: 2, username: 'bob' }),
            ).rejects.toThrow(ForbiddenException);

            const deleteMock = jest.fn().mockResolvedValue(undefined);
            const serviceAdmin = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue(ownerPage) } as any,
                {} as any,
                {} as any,
                {} as any,
                {
                    getRepository: jest.fn().mockReturnValue({
                        findOne: jest.fn().mockResolvedValue({ id: 1, roles: [{ name: '超级管理员' }] }),
                    }),
                    transaction: jest.fn(cb => cb({ delete: deleteMock, count: jest.fn().mockResolvedValue(0) })),
                } as any,
            );

            const res = await serviceAdmin.deletePage({ id: 9 }, { userId: 1, username: 'super' });
            expect(res.deleted).toBe(true);
        });
    });

    describe('workflow approval integration (startRecordApproval & lock guard)', () => {
        it('starts workflow approval from record, persists approvalInstanceId, and locks active approval mutation', async () => {
            const page = { id: 1, code: 'leave_app', name: '请假台账', formDesignId: 66, status: '1', fieldsIr: [] };
            const record: any = {
                id: 101,
                pageId: 1,
                pageCode: 'leave_app',
                data: { reason: '年假', days: 2 },
                approvalInstanceId: null,
            };

            const startWorkflowMock = jest.fn().mockResolvedValue({
                instanceId: 9001,
                workflowName: '请假审批流',
                status: '0',
                message: '已提交审批',
            });

            const saveRecordMock = jest.fn(async r => r);
            const approvalRepoMock = {
                find: jest.fn().mockResolvedValue([{ id: 9001, status: '1', workflowId: 5, formData: {} }]),
            };

            const service = new LowcodeCrudService(
                { findOne: jest.fn().mockResolvedValue(page) } as any,
                {
                    findOne: jest.fn().mockResolvedValue(record),
                    save: saveRecordMock,
                } as any,
                {} as any,
                {} as any,
                { getRepository: jest.fn().mockReturnValue(approvalRepoMock) } as any,
                { startWorkflow: startWorkflowMock } as any,
            );

            const started = await service.startRecordApproval(
                { id: 101, pageCode: 'leave_app' },
                { userId: 7, username: 'alice' },
            );
            expect(started.approvalInstanceId).toBe(9001);
            expect(record.approvalInstanceId).toBe(9001);
            expect(startWorkflowMock).toHaveBeenCalledWith(
                66,
                expect.objectContaining({ reason: '年假', _crudRecordId: 101 }),
                7,
                undefined,
            );

            // 审批中禁止编辑、删除与重复发起
            await expect(service.deleteRecord({ id: 101 })).rejects.toThrow(BadRequestException);
            await expect(
                service.startRecordApproval({ id: 101 }, { userId: 7, username: 'alice' }),
            ).rejects.toThrow(BadRequestException);
        });

        it('converts standalone FormDesign schema into CrudPage idempotently via convertFromFormDesign', async () => {
            const formDesignRecord: any = {
                id: 55,
                name: '通用请假申请单',
                description: '',
                status: '2',
                schema: JSON.stringify([
                    {
                        id: 'leaveType',
                        type: 'select',
                        props: { label: '请假类型', dictCode: 'type_leave', required: true },
                    },
                    {
                        id: 'reason',
                        type: 'textarea',
                        props: { label: '请假事由', required: true },
                    },
                ]),
                ui_config: { labelWidth: 110, labelPosition: 'right', size: 'default' },
            };

            const savedPages: any[] = [];
            const formDesignRepoMock = {
                findOne: jest.fn().mockResolvedValue(formDesignRecord),
                save: jest.fn(async f => f),
            };

            const pageRepoMock = {
                findOne: jest.fn().mockResolvedValue(null),
                create: jest.fn(obj => obj),
                save: jest.fn(async p => {
                    const saved = { ...p, id: 888 };
                    savedPages.push(saved);
                    return saved;
                }),
            };

            const menuRepoMock = {
                findOne: jest.fn().mockResolvedValue({ id: 10, code: 'lowcode_apps', name: '业务应用' }),
            };

            const service = new LowcodeCrudService(
                pageRepoMock as any,
                {} as any,
                menuRepoMock as any,
                {} as any,
                { getRepository: jest.fn().mockReturnValue(formDesignRepoMock) } as any,
            );

            const result = await service.convertFromFormDesign({ formDesignId: 55 }, { userId: 1, username: 'admin' });
            expect(result.defaultParentId).toBe(10);
            expect(result.menuPublished).toBe(false);
            expect(result.page.code).toBe('form_55');
            expect(result.page.formDesignId).toBe(55);
            expect(result.page.fieldsIr).toHaveLength(2);
            expect(result.page.fieldsIr[0].dictCode).toBe('type_leave');
            expect(formDesignRecord.status).toBe('1');
            expect(savedPages).toHaveLength(1);
        });
    });
});
