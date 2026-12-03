import {
    BadRequestException,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
    OnModuleInit,
    Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { CrudPage } from './entities/crud-page.entity';
import { CrudRecord } from './entities/crud-record.entity';
import {
    BatchDeleteRecordDto,
    ConvertFormDesignDto,
    CreateRecordDto,
    DeleteCrudPageDto,
    DeleteRecordDto,
    GenerateCrudDto,
    PublishMenuDto,
    QueryCrudPageDto,
    QueryRecordsDto,
    RecordDetailDto,
    SaveCrudPageDto,
    StartRecordApprovalDto,
    UpdateRecordDto,
} from './dto/lowcode-crud.dto';
import {
    FIELD_KEY_REGEX,
    FieldMetadata,
    GeneratedCrudSchema,
    RESERVED_FIELD_KEYS,
} from './interfaces/field-metadata.interface';
import { generateCrudSchemaWithAi, IncrementalCrudContext, normalizeFieldMetadata, validateFieldsIr } from './lowcode-crud.ai';
import { inferLayoutModeFromSchema, syncFieldsIrFromFormSchema } from './utils/form-schema-sync';
import { getFieldRulePreset } from './utils/field-rules.registry';
import { MenusService } from '../menus/menus.service';
import { Menu } from '../menus/entities/menu.entity';
import { FormDesign } from '../form-design/entities/form-design.entity';
import { ApprovalInstance } from '../logic-flow/entities/approval-instance.entity';
import { LogicFlowService } from '../logic-flow/logic-flow.service';
import {
    DataScopeService,
    RequestUserContext,
    UserDataScopeContext,
} from '../common/data-scope/data-scope.service';

export type SseEventCallback = (eventName: 'think' | 'field' | 'done' | 'error', payload: Record<string, any>) => void;
export type { RequestUserContext };

const RECORD_SYSTEM_KEYS = new Set([
    'pageId',
    'pageCode',
    'page',
    'pageNum',
    'pageSize',
    'keyword',
    'filters',
    'sortField',
    'sortOrder',
    'approvalInstanceId',
    'approvalStatus',
    'approvalSuspended',
    'approvalWorkflowId',
    'total',
]);

const BUSINESS_APPS_MENU_CODE = 'lowcode_apps';

@Injectable()
export class LowcodeCrudService implements OnModuleInit {
    private readonly logger = new Logger(LowcodeCrudService.name);

    constructor(
        @InjectRepository(CrudPage)
        private readonly pageRepo: Repository<CrudPage>,
        @InjectRepository(CrudRecord)
        private readonly recordRepo: Repository<CrudRecord>,
        @InjectRepository(Menu)
        private readonly menuRepo: Repository<Menu>,
        private readonly menusService: MenusService,
        private readonly dataSource: DataSource,
        @Optional()
        private readonly logicFlowService?: LogicFlowService,
        @Optional()
        private readonly dataScopeService?: DataScopeService,
    ) {}

    async onModuleInit(): Promise<void> {
        await this.ensureBusinessAppsRootMenu();
    }

    /**
     * 幂等确保“业务应用”一级归口菜单存在，统一承载低代码发布生成的业务台账页面
     */
    async ensureBusinessAppsRootMenu(): Promise<Menu | null> {
        try {
            if (typeof this.menuRepo?.findOne !== 'function') return null;
            const existing = await this.menuRepo.findOne({
                where: { code: BUSINESS_APPS_MENU_CODE },
            });
            if (existing) return existing;

            return await this.menusService.create({
                name: '业务应用',
                url: 'business-apps',
                component: '',
                icon: 'Grid',
                sorts: 50,
                code: BUSINESS_APPS_MENU_CODE,
                menutype: '1',
                vuepage: '1',
                isscreen: '1',
                keepalive: '1',
                parentId: null,
            } as any);
        } catch (err: any) {
            this.logger.warn(`初始化「业务应用」目录菜单失败: ${err?.message || err}`);
            try {
                return await this.menuRepo.findOne({ where: { code: BUSINESS_APPS_MENU_CODE } });
            } catch {
                return null;
            }
        }
    }

    /**
     * AI 一句话生成/增量微调 CRUD 元数据 IR (同步返回)
     */
    async generateSchema(dto: GenerateCrudDto): Promise<GeneratedCrudSchema> {
        const context = await this.resolveIncrementalContext(dto);
        return await generateCrudSchemaWithAi(dto.prompt, dto.existingCode, undefined, context);
    }

    /**
     * AI 一句话生成/增量微调 CRUD 元数据 IR (SSE 流式推送 think / field / done / error)
     */
    async generateSchemaStream(
        dto: GenerateCrudDto,
        emit: SseEventCallback,
        isAborted?: () => boolean,
    ): Promise<void> {
        try {
            const context = await this.resolveIncrementalContext(dto);
            const isIncremental = Boolean(context?.fieldsIr?.length);

            emit('think', {
                type: 'think',
                step: 'analyzing',
                message: isIncremental
                    ? '正在分析增量修改指令并与当前字段模型对齐...'
                    : '正在理解业务描述并规划实体字段与检索模型...',
            });

            if (isAborted?.()) return;

            emit('think', {
                type: 'think',
                step: 'modeling',
                message: isIncremental
                    ? '正在调用大模型对现有 FieldMetadata 进行增量微调...'
                    : '正在调用大模型推演 FieldMetadata 单数据源契约...',
            });

            const schema = await generateCrudSchemaWithAi(
                dto.prompt,
                dto.existingCode,
                (step, message) => {
                    if (!isAborted?.()) {
                        emit('think', { type: 'think', step, message });
                    }
                },
                context,
            );

            if (isAborted?.()) return;

            emit('think', {
                type: 'think',
                step: 'assembling',
                message: `模型校验通过，正在逐项输出 ${schema.fieldsIr.length} 个字段定义...`,
            });

            const total = schema.fieldsIr.length;
            for (let i = 0; i < total; i++) {
                if (isAborted?.()) return;
                emit('field', {
                    type: 'field',
                    index: i,
                    total,
                    field: schema.fieldsIr[i],
                });
                await this.sleep(50);
            }

            if (isAborted?.()) return;

            emit('done', {
                type: 'done',
                ...schema,
            });
        } catch (error: any) {
            this.logger.error(`AI 流式生成失败: ${error?.message}`, error?.stack);
            if (!isAborted?.()) {
                emit('error', {
                    type: 'error',
                    message: error?.message || 'AI 生成 CRUD 模型失败',
                });
            }
        }
    }

    /**
     * 解析增量微调上下文（优先前端透传的 currentFieldsIr，否则按 existingCode 从数据库加载）
     */
    private async resolveIncrementalContext(dto: GenerateCrudDto): Promise<IncrementalCrudContext | undefined> {
        if (Array.isArray(dto.currentFieldsIr) && dto.currentFieldsIr.length > 0) {
            return {
                fieldsIr: dto.currentFieldsIr,
                name: dto.currentName,
                description: dto.currentDescription,
            };
        }
        const cleanCode = typeof dto.existingCode === 'string' ? dto.existingCode.trim() : '';
        if (cleanCode) {
            const existing = await this.pageRepo.findOne({ where: { code: cleanCode } });
            if (existing && Array.isArray(existing.fieldsIr) && existing.fieldsIr.length > 0) {
                return {
                    fieldsIr: existing.fieldsIr,
                    name: dto.currentName || existing.name,
                    description: dto.currentDescription || existing.description,
                };
            }
        }
        return undefined;
    }

    /**
     * 保存或更新低代码 CRUD 页面定义（事务内同步维护关联 FormDesign 表单设计表）
     */
    async savePage(dto: SaveCrudPageDto, userOrUsername?: string | RequestUserContext): Promise<CrudPage> {
        const currentUser: RequestUserContext | undefined =
            typeof userOrUsername === 'string'
                ? { username: userOrUsername }
                : userOrUsername;
        const username = currentUser?.username;
        const fieldErrors = validateFieldsIr(dto.fieldsIr);
        if (fieldErrors.length > 0) {
            throw new BadRequestException(`fieldsIr 校验失败: ${fieldErrors[0]}`);
        }

        const normalizedFields = dto.fieldsIr.map(f => normalizeFieldMetadata(f));
        const normalizedCode = dto.code.trim();

        if (dto.formSchema !== undefined && dto.formSchema !== null) {
            if (!Array.isArray(dto.formSchema)) {
                throw new BadRequestException('formSchema 必须为数组');
            }
            const hasMalformedItem = dto.formSchema.some(
                item => !item || typeof item !== 'object' || Array.isArray(item),
            );
            if (hasMalformedItem) {
                throw new BadRequestException('formSchema 存在非法元素，仅允许包含组件对象');
            }
        }

        if (dto.id) {
            const target = await this.pageRepo.findOne({ where: { id: dto.id } });
            if (target) {
                await this.assertModulePermission(target, currentUser, '修改');
            }
        } else if (dto.overwrite) {
            const existing = await this.pageRepo.findOne({ where: { code: normalizedCode } });
            if (existing) {
                await this.assertModulePermission(existing, currentUser, '覆盖');
            }
        }

        return await this.dataSource.transaction(async manager => {
            let page: CrudPage | null = null;

            if (dto.id) {
                page = await manager.findOne(CrudPage, { where: { id: dto.id } });
                if (!page) {
                    throw new NotFoundException(`未找到 ID 为 ${dto.id} 的低代码页面`);
                }
                const conflict = await manager.findOne(CrudPage, { where: { code: normalizedCode } });
                if (conflict && conflict.id !== page.id) {
                    throw new BadRequestException(`页面编码 "${normalizedCode}" 已被其他页面占用`);
                }
            } else {
                const existingByCode = await manager.findOne(CrudPage, { where: { code: normalizedCode } });
                if (existingByCode) {
                    if (!dto.overwrite) {
                        throw new BadRequestException(`页面编码 "${normalizedCode}" 已存在，请更换编码`);
                    }
                    page = existingByCode;
                } else {
                    page = manager.create(CrudPage, {
                        createdBy: username || 'system',
                    });
                }
            }

            page.code = normalizedCode;
            page.name = dto.name.trim();
            page.description = dto.description ?? page.description ?? '';
            page.fieldsIr = normalizedFields;
            page.tableConfig = dto.tableConfig ?? page.tableConfig ?? {
                title: `${page.name}列表`,
                pagination: true,
                showSelection: true,
                showIndex: true,
                operationWidth: 180,
            };
            const rawFormSchema = dto.formSchema ?? page.formSchema ?? [];
            page.formSchema = Array.isArray(rawFormSchema)
                ? rawFormSchema.filter(item => item && typeof item === 'object' && !Array.isArray(item))
                : [];
            page.uiConfig = dto.uiConfig ?? page.uiConfig ?? {
                labelWidth: '100px',
                labelPosition: 'right',
                size: 'default',
                dialogWidth: '680px',
            };
            if (dto.status !== undefined && dto.status !== null) {
                page.status = String(dto.status);
            } else if (!page.status) {
                page.status = '1';
            }

            // 同步写入/更新 form_design，支持在表单设计器中精修与接入工作流审批
            let formDesign: FormDesign | null = null;
            if (page.formDesignId) {
                formDesign = await manager.findOne(FormDesign, { where: { id: Number(page.formDesignId) } });
            }
            if (!formDesign) {
                formDesign = manager.create(FormDesign, {});
            }

            const rawLabelWidth = String(page.uiConfig?.labelWidth ?? '100').replace(/px$/i, '');
            formDesign.name = page.name;
            formDesign.description = page.description ?? '';
            formDesign.schema = JSON.stringify(page.formSchema || []);
            formDesign.ui_config = {
                name: page.name,
                labelWidth: Number(rawLabelWidth) || 100,
                labelPosition: page.uiConfig?.labelPosition || 'right',
                size: page.uiConfig?.size || 'default',
                layoutMode: page.uiConfig?.layoutMode || 'flat',
            };
            formDesign.status = page.status;

            const savedFormDesign = await manager.save(FormDesign, formDesign);
            page.formDesignId = Number(savedFormDesign.id);

            return await manager.save(CrudPage, page);
        });
    }

    /**
     * 分页查询低代码页面列表（按需裁剪：列表仅返回元信息摘要与菜单发布状态，不返回臃肿的 fieldsIr / formSchema）
     */
    async listPages(query: QueryCrudPageDto) {
        const page = Math.max(1, Number(query.page ?? query.pageNum) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 10));
        const qb = this.pageRepo.createQueryBuilder('page');
        if (typeof qb.select === 'function') {
            qb.select([
                'page.id',
                'page.code',
                'page.name',
                'page.description',
                'page.formDesignId',
                'page.status',
                'page.createdBy',
                'page.created_at',
                'page.updated_at',
            ]);
        }

        const keyword = query.keyword?.trim();
        if (keyword) {
            qb.andWhere('(page.code LIKE :kw OR page.name LIKE :kw OR page.description LIKE :kw)', {
                kw: `%${keyword}%`,
            });
        }
        if (query.status !== undefined && query.status !== null && query.status !== '') {
            qb.andWhere('page.status = :status', { status: String(query.status) });
        }

        qb.orderBy('page.id', 'DESC')
            .skip((page - 1) * pageSize)
            .take(pageSize);

        const [rawList, total] = await qb.getManyAndCount();
        let publishedMenuCodes = new Set<string>();
        if (rawList.length > 0 && typeof this.menuRepo?.find === 'function') {
            const menuCodes = rawList.map(item => `lowcode_${item.code}`);
            const menus = await this.menuRepo.find({
                where: { code: In(menuCodes) },
                select: ['id', 'code'],
            });
            publishedMenuCodes = new Set(menus.map(m => m.code));
        }

        const list = rawList.map(item => ({
            id: item.id,
            code: item.code,
            name: item.name,
            description: item.description,
            formDesignId: item.formDesignId,
            status: item.status,
            createdBy: item.createdBy,
            created_at: item.created_at,
            updated_at: item.updated_at,
            menuPublished: publishedMenuCodes.has(`lowcode_${item.code}`),
        }));
        return { list, total, page, pageSize };
    }

    /**
     * 将传统表单设计器 (FormDesign) 一键转化或幂等获取为业务台账页面 (CrudPage)，以便统一发布菜单与使用运行页
     */
    async convertFromFormDesign(dto: ConvertFormDesignDto, currentUser?: RequestUserContext) {
        const formDesignRepo = this.dataSource.getRepository(FormDesign);
        const formDesign = await formDesignRepo.findOne({ where: { id: Number(dto.formDesignId) } });
        if (!formDesign) {
            throw new NotFoundException(`未找到 ID 为 ${dto.formDesignId} 的表单设计`);
        }

        const rootMenu = await this.ensureBusinessAppsRootMenu();
        const defaultParentId = rootMenu?.id ?? 0;

        const existingPage = await this.pageRepo.findOne({
            where: { formDesignId: Number(formDesign.id) },
        });
        if (existingPage) {
            const linkedMenu =
                typeof this.menuRepo?.findOne === 'function'
                    ? await this.menuRepo.findOne({
                          where: { code: `lowcode_${existingPage.code}` },
                          relations: ['roles'],
                      })
                    : null;
            return {
                page: existingPage,
                defaultParentId,
                menuPublished: Boolean(linkedMenu),
                menu: linkedMenu
                    ? {
                          ...linkedMenu,
                          roleIds: Array.isArray(linkedMenu.roles) ? linkedMenu.roles.map(r => r.id) : [],
                          roles: undefined,
                      }
                    : null,
            };
        }

        let parsedSchema: any[] = [];
        if (typeof formDesign.schema === 'string' && formDesign.schema.trim()) {
            try {
                const raw = JSON.parse(formDesign.schema);
                if (Array.isArray(raw)) parsedSchema = raw;
            } catch {
                parsedSchema = [];
            }
        } else if (Array.isArray(formDesign.schema)) {
            parsedSchema = formDesign.schema;
        }

        const fieldsIr = syncFieldsIrFromFormSchema(parsedSchema, []);
        if (!fieldsIr.length) {
            throw new BadRequestException('请先在表单画布中添加至少一个有效业务字段，再发布为业务台账菜单');
        }

        const baseCode = dto.code?.trim() || `form_${formDesign.id}`;
        let finalCode = baseCode;
        let suffix = 1;
        while (await this.pageRepo.findOne({ where: { code: finalCode } })) {
            finalCode = `${baseCode}_${suffix}`;
            suffix += 1;
        }

        const uiSrc = formDesign.ui_config && typeof formDesign.ui_config === 'object' ? formDesign.ui_config : {};
        const rawWidth = String(uiSrc.labelWidth ?? '100').replace(/px$/i, '');
        const pageName = dto.name?.trim() || formDesign.name || `表单台账_${formDesign.id}`;

        const pageEntity = this.pageRepo.create({
            code: finalCode,
            name: pageName,
            description: formDesign.description || '',
            fieldsIr,
            tableConfig: {
                title: `${pageName}列表`,
                pagination: true,
                showSelection: true,
                showIndex: true,
                operationWidth: 180,
            },
            formSchema: parsedSchema,
            uiConfig: {
                labelWidth: `${Number(rawWidth) || 100}px`,
                labelPosition: uiSrc.labelPosition || 'right',
                size: uiSrc.size || 'default',
                dialogWidth: '740px',
                layoutMode: inferLayoutModeFromSchema(parsedSchema, 'flat'),
            },
            formDesignId: Number(formDesign.id),
            status: '1',
            createdBy: currentUser?.username || 'system',
        });

        const savedPage = await this.pageRepo.save(pageEntity);
        if (String(formDesign.status) !== '1') {
            formDesign.status = '1';
            await formDesignRepo.save(formDesign);
        }

        return {
            page: savedPage,
            defaultParentId,
            menuPublished: false,
            menu: null,
        };
    }

    /**
     * 获取页面详情（支持 id 或 code）
     */
    async getPageDetail(id?: number, code?: string): Promise<CrudPage> {
        return await this.resolvePage(id, code);
    }

    /**
     * 删除低代码页面及其关联运行态数据（校验创建人/超管权限，同步清理已发布菜单）
     */
    async deletePage(dto: DeleteCrudPageDto, currentUser?: RequestUserContext): Promise<{ deleted: boolean; id: number }> {
        const page = await this.resolvePage(dto.id, dto.code);
        await this.assertModulePermission(page, currentUser, '删除');

        await this.dataSource.transaction(async manager => {
            await manager.delete(CrudRecord, { pageId: page.id });
            await manager.delete(CrudPage, { id: page.id });

            if (page.formDesignId) {
                const linkedFormId = Number(page.formDesignId);
                const refCount = await manager.count(ApprovalInstance, { where: { formId: linkedFormId } });
                if (refCount === 0) {
                    await manager.delete(FormDesign, { id: linkedFormId });
                }
            }
        });

        try {
            const linkedMenu = await this.menuRepo.findOne({ where: { code: `lowcode_${page.code}` } });
            if (linkedMenu) {
                await this.menusService.remove(linkedMenu.id);
            }
        } catch (err: any) {
            this.logger.warn(`删除页面时清理关联菜单失败 (code=${page.code}): ${err?.message || err}`);
        }

        return { deleted: true, id: page.id };
    }

    /**
     * 查询低代码页面关联的已发布菜单详情（含默认父级“业务应用”ID，供前端弹窗预填与回显）
     */
    async getPublishedMenu(code?: string) {
        const cleanCode = typeof code === 'string' ? code.trim() : '';
        if (!cleanCode) {
            throw new BadRequestException('请提供页面编码 code');
        }
        const rootMenu = await this.ensureBusinessAppsRootMenu();
        const defaultParentId = rootMenu?.id ?? 0;

        const menuCode = cleanCode.startsWith('lowcode_') ? cleanCode : `lowcode_${cleanCode}`;
        const menu = await this.menuRepo.findOne({
            where: { code: menuCode },
            relations: ['roles'],
        });
        if (!menu) {
            return {
                menu: null,
                defaultParentId,
            };
        }
        return {
            menu: {
                ...menu,
                roleIds: Array.isArray(menu.roles) ? menu.roles.map(r => r.id) : [],
                roles: undefined,
            },
            defaultParentId,
        };
    }

    /**
     * 为父级目录增量补充角色权限（防止普通角色拿到了子菜单权限但看不到父目录）
     */
    async syncParentMenuRoles(parentId: number, roleIds: number[] = []) {
        if (!parentId || !Array.isArray(roleIds) || roleIds.length === 0) {
            return { updated: false };
        }
        const parentMenu = await this.menuRepo.findOne({
            where: { id: parentId },
            relations: ['roles'],
        });
        if (!parentMenu) return { updated: false };

        const existingIds = Array.isArray(parentMenu.roles) ? parentMenu.roles.map(r => r.id) : [];
        const mergedIds = Array.from(new Set([...existingIds, ...roleIds.map(Number).filter(id => id > 0)]));
        if (mergedIds.length === existingIds.length) {
            return { updated: false };
        }

        await this.menusService.update(parentMenu.id, {
            id: parentMenu.id,
            name: parentMenu.name,
            url: parentMenu.url,
            component: parentMenu.component,
            icon: parentMenu.icon,
            sorts: parentMenu.sorts,
            code: parentMenu.code,
            menutype: parentMenu.menutype,
            vuepage: parentMenu.vuepage,
            isscreen: parentMenu.isscreen,
            keepalive: parentMenu.keepalive,
            parentId: parentMenu.parentId,
            roleIds: mergedIds,
        } as any);

        return { updated: true, roleIds: mergedIds };
    }

    /**
     * 一键发布页面到系统菜单 (menus 表)
     */
    async publishMenu(dto: PublishMenuDto): Promise<{ menu: Menu; routePath: string }> {
        const page = await this.resolvePage(dto.pageId, dto.pageCode);
        const menuCode = `lowcode_${page.code}`;
        const menuUrl = `lowcode-runtime/${page.code}`;
        const menuName = dto.name?.trim() || page.name;
        const icon = dto.icon?.trim() || 'Grid';
        const sorts = dto.sorts ?? 99;
        let parentId = dto.parentId ?? null;
        if (!parentId) {
            const rootMenu = await this.ensureBusinessAppsRootMenu();
            parentId = rootMenu?.id ?? null;
        }

        const existing = await this.menuRepo.findOne({
            where: { code: menuCode },
            relations: ['roles'],
        });

        let savedMenu: Menu;
        if (existing) {
            const existingRoleIds = Array.isArray(existing.roles) ? existing.roles.map(r => r.id) : [];
            const roleIds = Array.isArray(dto.roleIds) ? dto.roleIds : existingRoleIds;
            savedMenu = await this.menusService.update(existing.id, {
                id: existing.id,
                name: menuName,
                url: menuUrl,
                component: 'lowcodeCrud/CrudRuntimePage',
                icon,
                sorts,
                code: menuCode,
                menutype: '1',
                vuepage: '1',
                isscreen: '1',
                parentId,
                roleIds,
            } as any);
        } else {
            savedMenu = await this.menusService.create({
                name: menuName,
                url: menuUrl,
                component: 'lowcodeCrud/CrudRuntimePage',
                icon,
                sorts,
                code: menuCode,
                menutype: '1',
                vuepage: '1',
                isscreen: '1',
                parentId,
                ...(Array.isArray(dto.roleIds) ? { roleIds: dto.roleIds } : {}),
            } as any);
        }

        return {
            menu: savedMenu,
            routePath: `/home/${menuUrl}`,
        };
    }

    /**
     * 运行态数据分页查询（严格白名单校验 + 全参数化 JSON 查询 + 行级数据权限过滤）
     */
    async listRecords(dto: QueryRecordsDto, currentUser?: RequestUserContext) {
        const pageEntity = await this.resolvePage(dto.pageId, dto.pageCode);
        const whitelist = this.buildFieldWhitelist(pageEntity.fieldsIr);
        const scopeCtx = await this.resolveRecordScopeContext(currentUser);

        const page = Math.max(1, Number(dto.page ?? dto.pageNum) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(dto.pageSize) || 10));

        const qb = this.recordRepo.createQueryBuilder('record');
        qb.where('record.pageId = :pageId', { pageId: pageEntity.id });

        if (scopeCtx) {
            this.getDataScopeService().applyDataScope(qb, scopeCtx, {
                alias: 'record',
                isPublicReadonly: this.isPublicReadonlyPage(pageEntity),
            });
        }

        // 1. 全局关键字搜索（仅作用在白名单内的 searchable 文本/枚举字段上）
        const keyword = typeof dto.keyword === 'string' ? dto.keyword.trim() : '';
        if (keyword) {
            const searchableTextFields = Array.from(whitelist.values()).filter(
                f =>
                    f.searchable &&
                    ['input', 'textarea', 'richtext', 'select', 'radio'].includes(f.widgetType),
            );
            const fallbackFields =
                searchableTextFields.length > 0
                    ? searchableTextFields
                    : Array.from(whitelist.values()).filter(f => ['input', 'textarea'].includes(f.widgetType));

            if (fallbackFields.length > 0) {
                const orExprs: string[] = [];
                const kwParams: Record<string, any> = { kwVal: `%${keyword}%` };
                fallbackFields.forEach((f, idx) => {
                    const pathParam = `kwPath_${idx}`;
                    kwParams[pathParam] = `$.${f.key}`;
                    orExprs.push(`JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) LIKE :kwVal`);
                });
                qb.andWhere(`(${orExprs.join(' OR ')})`, kwParams);
            }
        }

        // 2. 收集字段过滤参数：支持 filters 对象及顶层扁平 searchParam
        const filterMap = new Map<string, any>();
        for (const [k, v] of Object.entries(dto)) {
            if (!RECORD_SYSTEM_KEYS.has(k) && whitelist.has(k)) {
                filterMap.set(k, v);
            }
        }
        if (dto.filters && typeof dto.filters === 'object') {
            for (const [k, v] of Object.entries(dto.filters)) {
                if (whitelist.has(k)) {
                    filterMap.set(k, v);
                }
            }
        }

        // 3. 按字段元数据安全构建参数化过滤条件（key 与 value 全部参数化绑定）
        let paramIdx = 0;
        for (const [key, rawVal] of filterMap.entries()) {
            const field = whitelist.get(key);
            if (!field) continue;
            if (rawVal === undefined || rawVal === null || rawVal === '') continue;
            if (Array.isArray(rawVal) && rawVal.length === 0) continue;

            const pathParam = `fPath_${paramIdx}`;
            const valParam = `fVal_${paramIdx}`;
            const jsonPath = `$.${field.key}`;
            paramIdx++;

            if (field.widgetType === 'checkbox' || field.widgetType === 'cascader' || field.dataType === 'array') {
                const arrVal = Array.isArray(rawVal) ? rawVal : [rawVal];
                const subConds: string[] = [];
                const subParams: Record<string, any> = { [pathParam]: jsonPath };
                arrVal.forEach((item, subIdx) => {
                    const strTrimmed = typeof item === 'string' ? item.trim() : '';
                    const numericVal =
                        typeof item === 'number'
                            ? item
                            : strTrimmed !== '' && /^-?\d+(\.\d+)?$/.test(strTrimmed)
                              ? Number(strTrimmed)
                              : NaN;

                    if (Number.isFinite(numericVal)) {
                        const numParam = `${valParam}_${subIdx}_num`;
                        const strParam = `${valParam}_${subIdx}_str`;
                        subParams[numParam] = JSON.stringify(numericVal);
                        subParams[strParam] = JSON.stringify(String(item));
                        subConds.push(
                            `(JSON_CONTAINS(record.data, :${numParam}, :${pathParam}) OR JSON_CONTAINS(record.data, :${strParam}, :${pathParam}))`,
                        );
                    } else {
                        const itemParam = `${valParam}_${subIdx}`;
                        subParams[itemParam] = JSON.stringify(item);
                        subConds.push(`JSON_CONTAINS(record.data, :${itemParam}, :${pathParam})`);
                    }
                });
                if (subConds.length > 0) {
                    const joinOp = field.widgetType === 'cascader' ? ' AND ' : ' OR ';
                    qb.andWhere(`(${subConds.join(joinOp)})`, subParams);
                }
                continue;
            }

            if (field.widgetType === 'date-picker' || field.dataType === 'date' || field.dataType === 'datetime') {
                const start = Array.isArray(rawVal) ? rawVal[0] : rawVal?.start;
                const end = Array.isArray(rawVal) ? rawVal[1] : rawVal?.end;
                if (Array.isArray(rawVal) || (rawVal && typeof rawVal === 'object')) {
                    if (start) {
                        const startStr = String(start).trim();
                        qb.andWhere(
                            `JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) >= :${valParam}_start`,
                            { [pathParam]: jsonPath, [`${valParam}_start`]: startStr },
                        );
                    }
                    if (end) {
                        const endTrim = String(end).trim();
                        const endStr = endTrim.length === 10 ? `${endTrim} 23:59:59` : endTrim;
                        qb.andWhere(
                            `JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) <= :${valParam}_end`,
                            { [pathParam]: jsonPath, [`${valParam}_end`]: endStr },
                        );
                    }
                } else {
                    const strVal = String(rawVal).trim();
                    if (strVal) {
                        qb.andWhere(`JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) LIKE :${valParam}`, {
                            [pathParam]: jsonPath,
                            [valParam]: `${strVal}%`,
                        });
                    }
                }
                continue;
            }

            if (field.widgetType === 'number' || field.widgetType === 'slider' || field.dataType === 'number') {
                if (Array.isArray(rawVal) || (rawVal && typeof rawVal === 'object')) {
                    const rawMin = Array.isArray(rawVal) ? rawVal[0] : rawVal.min;
                    const rawMax = Array.isArray(rawVal) ? rawVal[1] : rawVal.max;
                    const hasMin = rawMin !== undefined && rawMin !== null && rawMin !== '';
                    const hasMax = rawMax !== undefined && rawMax !== null && rawMax !== '';
                    const min = Number(rawMin);
                    const max = Number(rawMax);
                    if (hasMin && Number.isFinite(min)) {
                        qb.andWhere(
                            `CAST(JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) AS DECIMAL(20, 6)) >= :${valParam}_min`,
                            { [pathParam]: jsonPath, [`${valParam}_min`]: min },
                        );
                    }
                    if (hasMax && Number.isFinite(max)) {
                        qb.andWhere(
                            `CAST(JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) AS DECIMAL(20, 6)) <= :${valParam}_max`,
                            { [pathParam]: jsonPath, [`${valParam}_max`]: max },
                        );
                    }
                } else {
                    const num = Number(rawVal);
                    if (Number.isFinite(num)) {
                        qb.andWhere(
                            `CAST(JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) AS DECIMAL(20, 6)) = :${valParam}`,
                            { [pathParam]: jsonPath, [valParam]: num },
                        );
                    }
                }
                continue;
            }

            if (
                field.widgetType === 'select' ||
                field.widgetType === 'radio' ||
                field.widgetType === 'switch' ||
                field.dataType === 'enum' ||
                field.dataType === 'boolean'
            ) {
                if (Array.isArray(rawVal)) {
                    const vals = rawVal.filter(v => v !== undefined && v !== null && v !== '').map(v => String(v));
                    if (vals.length > 0) {
                        qb.andWhere(`JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) IN (:...${valParam})`, {
                            [pathParam]: jsonPath,
                            [valParam]: vals,
                        });
                    }
                } else {
                    qb.andWhere(`JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) = :${valParam}`, {
                        [pathParam]: jsonPath,
                        [valParam]: String(rawVal),
                    });
                }
                continue;
            }

            // 默认文本模糊检索 (input / textarea / richtext)
            const textVal = String(rawVal).trim();
            if (textVal) {
                qb.andWhere(`JSON_UNQUOTE(JSON_EXTRACT(record.data, :${pathParam})) LIKE :${valParam}`, {
                    [pathParam]: jsonPath,
                    [valParam]: `%${textVal}%`,
                });
            }
        }

        const sortDir: 'ASC' | 'DESC' = String(dto.sortOrder).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const sortField = typeof dto.sortField === 'string' ? dto.sortField.trim() : '';
        if (sortField === 'id' || sortField === 'created_at' || sortField === 'updated_at') {
            qb.orderBy(`record.${sortField}`, sortDir);
        } else {
            qb.orderBy('record.id', 'DESC');
        }
        qb.skip((page - 1) * pageSize).take(pageSize);

        const visibleTableKeys = new Set(
            (pageEntity.fieldsIr || [])
                .filter(f => f && f.key && f.showInTable !== false)
                .map(f => f.key),
        );

        const [records, total] = await qb.getManyAndCount();
        const approvalMap = await this.fetchApprovalMap(records);
        const list = records.map(r => this.formatRecordRow(r, visibleTableKeys, approvalMap, currentUser, scopeCtx));
        return { list, total, page, pageSize };
    }

    /**
     * 查询单条运行态记录完整详情（包含未在列表展示的富文本/长文本/附件字段，含数据范围校验）
     */
    async getRecordDetail(dto: RecordDetailDto, currentUser?: RequestUserContext) {
        const record = await this.recordRepo.findOne({ where: { id: dto.id } });
        if (!record) {
            throw new NotFoundException(`未找到 ID 为 ${dto.id} 的记录`);
        }
        if (dto.pageId && record.pageId !== dto.pageId) {
            throw new BadRequestException('记录不属于指定页面');
        }
        if (dto.pageCode && record.pageCode !== dto.pageCode) {
            throw new BadRequestException('记录不属于指定页面');
        }

        const scopeCtx = await this.resolveRecordScopeContext(currentUser);
        if (scopeCtx) {
            const pageEntity = await this.resolvePage(record.pageId, record.pageCode);
            const allowed = this.getDataScopeService().canViewRecord(
                record,
                scopeCtx,
                this.isPublicReadonlyPage(pageEntity),
            );
            if (!allowed) {
                throw new ForbiddenException('无权查看该记录');
            }
        }

        const approvalMap = await this.fetchApprovalMap([record]);
        return this.formatRecordRow(record, undefined, approvalMap, currentUser, scopeCtx);
    }

    /**
     * 基于运行态台账记录一键发起关联工作流审批（校验创建人所有权）
     */
    async startRecordApproval(dto: StartRecordApprovalDto, currentUser?: RequestUserContext) {
        if (!this.logicFlowService) {
            throw new BadRequestException('审批工作流引擎尚未就绪');
        }
        if (!currentUser?.userId) {
            throw new BadRequestException('无法识别当前发起人身份，请重新登录');
        }

        const record = await this.recordRepo.findOne({ where: { id: dto.id } });
        if (!record) {
            throw new NotFoundException(`未找到 ID 为 ${dto.id} 的记录`);
        }
        const page = await this.resolvePage(dto.pageId ?? record.pageId, dto.pageCode ?? record.pageCode);
        this.ensurePageEnabled(page);

        if (record.pageId !== page.id) {
            throw new BadRequestException('记录与目标页面不匹配');
        }
        if (!page.formDesignId) {
            throw new BadRequestException('当前模块尚未关联表单模型，请先保存模块配置');
        }

        const scopeCtx = await this.resolveRecordScopeContext(currentUser);
        if (scopeCtx) {
            this.getDataScopeService().assertRecordOwnership(record, currentUser, scopeCtx, '发起审批');
        }

        if (record.approvalInstanceId) {
            const approvalMap = await this.fetchApprovalMap([record]);
            const existing = approvalMap.get(Number(record.approvalInstanceId));
            if (existing && ['0', '1', '2'].includes(String(existing.status))) {
                throw new BadRequestException('该记录已在审批流程中或已审批通过，请勿重复发起');
            }
        }

        const workflowFormData: Record<string, any> = {
            ...(record.data || {}),
            formId: Number(page.formDesignId),
            userId: Number(currentUser.userId),
            _crudPageId: page.id,
            _crudPageCode: page.code,
            _crudRecordId: record.id,
        };

        const result = await this.logicFlowService.startWorkflow(
            Number(page.formDesignId),
            workflowFormData,
            Number(currentUser.userId),
            dto.workflowId,
        );

        record.approvalInstanceId = Number(result.instanceId);
        await this.recordRepo.save(record);

        return {
            ...result,
            recordId: record.id,
            approvalInstanceId: record.approvalInstanceId,
        };
    }

    /**
     * 新增运行态记录（自动记录创建人 ID 与所属部门 ID 快照）
     */
    async createRecord(dto: CreateRecordDto, userOrUsername?: string | RequestUserContext) {
        const currentUser: RequestUserContext | undefined =
            typeof userOrUsername === 'string'
                ? { username: userOrUsername }
                : userOrUsername;
        const page = await this.resolvePage(dto.pageId, dto.pageCode);
        this.ensurePageEnabled(page);
        const sanitizedData = this.sanitizeAndValidateRecordData(page.fieldsIr, dto.data, false);
        const scopeCtx = await this.resolveRecordScopeContext(currentUser);

        const entity = this.recordRepo.create({
            pageId: page.id,
            pageCode: page.code,
            data: sanitizedData,
            createdBy: currentUser?.username || 'system',
            createdById: currentUser?.userId ? Number(currentUser.userId) : null,
            deptId: scopeCtx?.organid ?? null,
        });

        const saved = await this.recordRepo.save(entity);
        return this.formatRecordRow(saved, undefined, undefined, currentUser, scopeCtx);
    }

    /**
     * 更新运行态记录（校验记录所有权与审批锁定状态）
     */
    async updateRecord(dto: UpdateRecordDto, currentUser?: RequestUserContext) {
        const record = await this.recordRepo.findOne({ where: { id: dto.id } });
        if (!record) {
            throw new NotFoundException(`未找到 ID 为 ${dto.id} 的记录`);
        }

        const page = await this.resolvePage(dto.pageId ?? record.pageId, dto.pageCode ?? record.pageCode);
        this.ensurePageEnabled(page);
        if (record.pageId !== page.id) {
            throw new BadRequestException('记录与目标页面不匹配');
        }
        const scopeCtx = await this.resolveRecordScopeContext(currentUser);
        if (scopeCtx) {
            this.getDataScopeService().assertRecordOwnership(record, currentUser, scopeCtx, '编辑');
        }
        await this.assertRecordMutable(record, '编辑');

        const mergedInput = { ...(record.data || {}), ...(dto.data || {}) };
        const sanitizedData = this.sanitizeAndValidateRecordData(page.fieldsIr, mergedInput, true);

        record.data = sanitizedData;
        const saved = await this.recordRepo.save(record);
        return this.formatRecordRow(saved, undefined, undefined, currentUser, scopeCtx);
    }

    /**
     * 删除单条运行态记录（校验记录所有权与审批锁定状态）
     */
    async deleteRecord(dto: DeleteRecordDto, currentUser?: RequestUserContext): Promise<{ deleted: boolean; id: number }> {
        const record = await this.recordRepo.findOne({ where: { id: dto.id } });
        if (!record) {
            throw new NotFoundException(`未找到 ID 为 ${dto.id} 的记录`);
        }
        if (dto.pageId && record.pageId !== dto.pageId) {
            throw new BadRequestException('记录不属于指定页面');
        }
        if (dto.pageCode && record.pageCode !== dto.pageCode) {
            throw new BadRequestException('记录不属于指定页面');
        }
        const page = await this.resolvePage(record.pageId, record.pageCode);
        this.ensurePageEnabled(page);
        const scopeCtx = await this.resolveRecordScopeContext(currentUser);
        if (scopeCtx) {
            this.getDataScopeService().assertRecordOwnership(record, currentUser, scopeCtx, '删除');
        }
        await this.assertRecordMutable(record, '删除');

        await this.recordRepo.delete(record.id);
        return { deleted: true, id: record.id };
    }

    /**
     * 批量删除运行态记录（校验每条目标记录所有权与审批锁定状态）
     */
    async batchDeleteRecords(
        dto: BatchDeleteRecordDto,
        currentUser?: RequestUserContext,
    ): Promise<{ deletedCount: number; ids: number[] }> {
        const validIds = (dto.ids || [])
            .map(id => Number(id))
            .filter(id => Number.isInteger(id) && id > 0);
        if (validIds.length === 0) {
            throw new BadRequestException('请提供有效的记录 ID 列表');
        }

        const where: Record<string, any> = { id: In(validIds) };
        if (dto.pageId || dto.pageCode) {
            const page = await this.resolvePage(dto.pageId, dto.pageCode);
            this.ensurePageEnabled(page);
            where.pageId = page.id;
        }

        const scopeCtx = await this.resolveRecordScopeContext(currentUser);
        if (typeof this.recordRepo?.find === 'function') {
            const targets = await this.recordRepo.find({ where });
            if (scopeCtx) {
                for (const item of targets) {
                    this.getDataScopeService().assertRecordOwnership(item, currentUser, scopeCtx, '批量删除');
                }
            }
            if (targets.some(r => Boolean(r.approvalInstanceId))) {
                const approvalMap = await this.fetchApprovalMap(targets);
                for (const item of targets) {
                    const inst = item.approvalInstanceId ? approvalMap.get(Number(item.approvalInstanceId)) : null;
                    if (inst && ['0', '1', '2'].includes(String(inst.status))) {
                        throw new BadRequestException(`记录 #${item.id} 处于审批中或已通过，禁止批量删除`);
                    }
                }
            }
        }

        const result = await this.recordRepo.delete(where);
        return {
            deletedCount: result.affected || 0,
            ids: validIds,
        };
    }

    /**
     * 解析 CrudPage（支持 pageId 或 pageCode）
     */
    private async resolvePage(id?: number, code?: string): Promise<CrudPage> {
        const cleanCode = typeof code === 'string' ? code.trim() : '';
        if (!id && !cleanCode) {
            throw new BadRequestException('必须提供 pageId 或 pageCode');
        }

        const page = id
            ? await this.pageRepo.findOne({ where: { id } })
            : await this.pageRepo.findOne({ where: { code: cleanCode } });

        if (!page) {
            throw new NotFoundException(`未找到对应的低代码页面 (${id ? `id=${id}` : `code=${cleanCode}`})`);
        }
        return page;
    }

    /**
     * 构建严格字段白名单，过滤一切非合法标识符或保留字
     */
    private buildFieldWhitelist(fieldsIr: FieldMetadata[] = []): Map<string, FieldMetadata> {
        const map = new Map<string, FieldMetadata>();
        for (const field of fieldsIr) {
            if (
                field &&
                typeof field.key === 'string' &&
                FIELD_KEY_REGEX.test(field.key) &&
                !RESERVED_FIELD_KEYS.has(field.key)
            ) {
                map.set(field.key, field);
            }
        }
        return map;
    }

    /**
     * 根据字段元数据白名单清洗并校验提交的业务数据
     */
    private sanitizeAndValidateRecordData(
        fieldsIr: FieldMetadata[] = [],
        inputData: Record<string, any> = {},
        isUpdate: boolean,
    ): Record<string, any> {
        const whitelist = this.buildFieldWhitelist(fieldsIr);
        const sanitized: Record<string, any> = {};

        for (const [key, field] of whitelist.entries()) {
            const hasKey = Object.prototype.hasOwnProperty.call(inputData, key);
            let value = hasKey ? inputData[key] : field.defaultValue;

            if (value === undefined && !isUpdate && field.defaultValue !== undefined) {
                value = field.defaultValue;
            }

            if (field.required) {
                const isEmptyArray = Array.isArray(value) && value.length === 0;
                const isEmptyScalar = value === undefined || value === null || value === '';
                if (isEmptyScalar || isEmptyArray) {
                    throw new BadRequestException(`${field.label || key} 不能为空`);
                }
            }

            if (value !== undefined && value !== null && value !== '') {
                const preset = getFieldRulePreset(field.ruleType);
                if (preset && !preset.regex.test(String(value).trim())) {
                    throw new BadRequestException(`${field.label || key}${preset.message}`);
                }
            }

            if (value !== undefined) {
                sanitized[key] = this.coerceFieldValue(field, value);
            }
        }

        return sanitized;
    }

    private coerceFieldValue(field: FieldMetadata, value: any): any {
        if (value === null) return null;
        if (field.widgetType === 'number' || field.widgetType === 'slider' || field.dataType === 'number') {
            if (value === '') return null;
            const num = Number(value);
            return Number.isFinite(num) ? num : value;
        }
        if (field.widgetType === 'switch' || field.dataType === 'boolean') {
            if (typeof value === 'boolean') return value;
            if (value === 'true' || value === 1 || value === '1') return true;
            if (value === 'false' || value === 0 || value === '0') return false;
            return Boolean(value);
        }
        if (
            field.widgetType === 'cascader' &&
            (field.defaultCurrentOrg || String(field.apiUrl || '').includes('/orgManagement'))
        ) {
            if (value === '') return null;
            return Array.isArray(value) ? (value[value.length - 1] ?? null) : value;
        }
        if (field.widgetType === 'checkbox' || field.widgetType === 'cascader' || field.dataType === 'array') {
            if (value === '') return [];
            return Array.isArray(value) ? value : [value];
        }
        return value;
    }

    /**
     * 停用状态拦截（草稿/停用模块禁止运行态写入操作）
     */
    private ensurePageEnabled(page: CrudPage): void {
        if (String(page.status ?? '1') === '0') {
            throw new BadRequestException(`模块「${page.name || page.code}」已停用，禁止写入或变更数据`);
        }
    }

    /**
     * 校验模块级变更权限（创建人本人或超级管理员可修改/删除模块）
     */
    private async assertModulePermission(
        page: CrudPage,
        currentUser: RequestUserContext | undefined,
        actionLabel: string,
    ): Promise<void> {
        if (!currentUser || (!currentUser.userId && !currentUser.username)) return;
        const owner = page.createdBy;
        if (!owner || owner === 'system') return;
        if (currentUser.username && currentUser.username === owner) return;

        const isAdmin = await this.isSuperAdminUser(currentUser.userId);
        if (isAdmin) return;

        throw new ForbiddenException(`仅模块创建人 (${owner}) 或超级管理员有权${actionLabel}「${page.name || page.code}」`);
    }

    private async isSuperAdminUser(userId?: number): Promise<boolean> {
        if (!userId || typeof this.dataSource?.getRepository !== 'function') return false;
        try {
            const userRepo = this.dataSource.getRepository('InternalUser') as any;
            const user = await userRepo.findOne({
                where: { id: userId },
                relations: ['roles'],
            });
            return Array.isArray(user?.roles) && user.roles.some((r: any) => r?.name === '超级管理员');
        } catch {
            return false;
        }
    }

    /**
     * 批量回查关联审批实例的最新状态
     */
    private async fetchApprovalMap(records: CrudRecord[]): Promise<Map<number, any>> {
        const map = new Map<number, any>();
        if (!Array.isArray(records) || records.length === 0) return map;
        const ids = Array.from(
            new Set(
                records
                    .map(r => Number(r.approvalInstanceId))
                    .filter(id => Number.isInteger(id) && id > 0),
            ),
        );
        if (ids.length === 0 || typeof this.dataSource?.getRepository !== 'function') return map;
        try {
            const repo = this.dataSource.getRepository(ApprovalInstance);
            const instances = await repo.find({
                where: { id: In(ids) as any },
                select: ['id', 'status', 'workflowId', 'formData'],
            });
            for (const inst of instances) {
                map.set(Number(inst.id), inst);
            }
        } catch {
            // 容错
        }
        return map;
    }

    private async assertRecordMutable(record: CrudRecord, actionLabel: string): Promise<void> {
        if (!record.approvalInstanceId) return;
        const approvalMap = await this.fetchApprovalMap([record]);
        const inst = approvalMap.get(Number(record.approvalInstanceId));
        if (inst && ['0', '1', '2'].includes(String(inst.status))) {
            throw new BadRequestException(`该记录处于审批中或已通过，禁止${actionLabel}`);
        }
    }

    private getDataScopeService(): DataScopeService {
        if (this.dataScopeService) {
            return this.dataScopeService;
        }
        return new DataScopeService(this.dataSource);
    }

    private async resolveRecordScopeContext(currentUser?: RequestUserContext): Promise<UserDataScopeContext | null> {
        if (!currentUser || (!currentUser.userId && !currentUser.username)) {
            return null;
        }
        return await this.getDataScopeService().resolveUserScopeContext(currentUser);
    }

    private isPublicReadonlyPage(page?: CrudPage | null): boolean {
        return page?.tableConfig?.visibilityMode === 'public_readonly';
    }

    /**
     * 将 CrudRecord 展平为 ProTable 可直接消费的行对象（列表模式按 showInTable 裁剪字段，详情模式返回完整 data）
     */
    private formatRecordRow(
        record: CrudRecord,
        visibleTableKeys?: Set<string>,
        approvalMap?: Map<number, any>,
        currentUser?: RequestUserContext,
        scopeCtx?: UserDataScopeContext | null,
    ): Record<string, any> {
        const safeData = record.data && typeof record.data === 'object' ? record.data : {};
        const instanceId = record.approvalInstanceId ? Number(record.approvalInstanceId) : null;
        const inst = instanceId && approvalMap ? approvalMap.get(instanceId) : null;
        const approvalMeta = {
            approvalInstanceId: instanceId,
            approvalStatus: inst ? String(inst.status) : null,
            approvalSuspended: Boolean(inst?.formData?._isSuspended),
            approvalWorkflowId: inst?.workflowId ? Number(inst.workflowId) : null,
        };
        const canOperate = scopeCtx
            ? this.getDataScopeService().canOperateRecord(record, currentUser, scopeCtx)
            : true;

        if (visibleTableKeys) {
            const projected: Record<string, any> = {};
            for (const key of visibleTableKeys) {
                if (Object.prototype.hasOwnProperty.call(safeData, key)) {
                    projected[key] = safeData[key];
                }
            }
            return {
                ...projected,
                ...approvalMeta,
                id: record.id,
                pageId: record.pageId,
                pageCode: record.pageCode,
                createdBy: record.createdBy,
                createdById: record.createdById ?? null,
                deptId: record.deptId ?? null,
                canOperate,
                created_at: record.created_at,
                updated_at: record.updated_at,
            };
        }

        return {
            ...safeData,
            ...approvalMeta,
            id: record.id,
            pageId: record.pageId,
            pageCode: record.pageCode,
            data: safeData,
            createdBy: record.createdBy,
            createdById: record.createdById ?? null,
            deptId: record.deptId ?? null,
            canOperate,
            created_at: record.created_at,
            updated_at: record.updated_at,
        };
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}
