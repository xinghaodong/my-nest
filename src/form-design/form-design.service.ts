import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import { CreateFormDesignDto } from './dto/create-form-design.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { FormDesign } from './entities/form-design.entity';
import { In, Repository } from 'typeorm';
import { BaseService } from '../common/services/base.service';
import { PageResult } from '../common/dto/pagination-query.dto';
import { QueryFormDesignDto } from './dto/query-form-design.dto';
import { CrudPage } from '../lowcode-crud/entities/crud-page.entity';
import { Menu } from '../menus/entities/menu.entity';
import { inferLayoutModeFromSchema, syncFieldsIrFromFormSchema } from '../lowcode-crud/utils/form-schema-sync';

@Injectable()
export class FormDesignService extends BaseService<FormDesign> {
    private readonly logger = new Logger(FormDesignService.name);

    constructor(
        @InjectRepository(FormDesign)
        private logicFlowRepository: Repository<FormDesign>,
        @InjectRepository(CrudPage)
        private readonly crudPageRepository: Repository<CrudPage>,
        @InjectRepository(Menu)
        private readonly menuRepository: Repository<Menu>,
    ) {
        super(logicFlowRepository);
    }

    private cleanSchema(schema: any[]): any[] {
        return schema.map(item => {
            if (item && typeof item === 'object') {
                if (item.props) {
                    item.props = this.cleanObject(item.props);
                }
                if (item.props?.columns) {
                    item.props.columns = item.props.columns.map((col: any) => {
                        if (col.list) {
                            col.list = this.cleanSchema(col.list);
                        }
                        return this.cleanObject(col);
                    });
                }
                return this.cleanObject(item);
            }
            return item;
        });
    }

    private cleanObject(obj: Record<string, any>): Record<string, any> {
        const result: Record<string, any> = {};
        for (const key in obj) {
            if (obj[key] !== undefined && typeof obj[key] !== 'function') {
                result[key] = obj[key];
            }
        }
        return result;
    }
    async create(createFormDesignDto: CreateFormDesignDto): Promise<FormDesign> {
        const formDesign = this.logicFlowRepository.create(createFormDesignDto);
        return await this.logicFlowRepository.save(formDesign);
    }

    /**
     * 分页多条件高级查询动态表单列表
     * 继承 BaseService 引擎，支持表单名称模糊检索、状态精确匹配及创建/更新时间区间检索
     */
    async findAll(query: QueryFormDesignDto = new QueryFormDesignDto()): Promise<PageResult<any>> {
        const result = await this.findPage(query, {
            alias: 'form',
            likeFields: ['name'],
            exactFields: ['status'],
            dateFields: ['created_at', 'updated_at'],
        });

        const rows = result?.data || [];
        if (rows.length > 0 && typeof this.crudPageRepository?.find === 'function') {
            const formIds = rows.map(r => Number(r.id)).filter(id => Number.isInteger(id) && id > 0);
            if (formIds.length > 0) {
                const pages = await this.crudPageRepository.find({
                    where: { formDesignId: In(formIds) },
                    select: ['id', 'code', 'formDesignId'],
                });
                const pageMap = new Map<number, CrudPage>();
                pages.forEach(p => {
                    if (p.formDesignId) pageMap.set(Number(p.formDesignId), p);
                });

                let publishedSet = new Set<string>();
                if (pages.length > 0 && typeof this.menuRepository?.find === 'function') {
                    const menuCodes = pages.map(p => `lowcode_${p.code}`);
                    const menus = await this.menuRepository.find({
                        where: { code: In(menuCodes) },
                        select: ['id', 'code'],
                    });
                    publishedSet = new Set(menus.map(m => m.code));
                }

                result.data = rows.map(r => {
                    const linked = pageMap.get(Number(r.id));
                    return {
                        ...r,
                        crudPageId: linked?.id ?? null,
                        crudPageCode: linked?.code ?? null,
                        menuPublished: linked ? publishedSet.has(`lowcode_${linked.code}`) : false,
                    };
                });
            }
        }

        return result;
    }

    async findAllNoPage(status?: string): Promise<FormDesign[]> {
        const where: any = {}; // 动态查询条件
        if (status) where.status = status;
        return await this.logicFlowRepository.find({
            where,
        });
    }

    async findOne(id: number): Promise<FormDesign> {
        const formDesign = await this.logicFlowRepository.findOneBy({ id });
        return formDesign;
    }

    async update(id: number, updateDto: any): Promise<FormDesign> {
        const formDesign = await this.logicFlowRepository.findOneBy({ id });
        if (!formDesign) {
            throw new HttpException('未找到表单设计', 404);
        }
        if (updateDto.name !== undefined) formDesign.name = updateDto.name;
        if (updateDto.description !== undefined) formDesign.description = updateDto.description;
        if (updateDto.schema !== undefined) formDesign.schema = updateDto.schema;
        if (updateDto.ui_config !== undefined) formDesign.ui_config = updateDto.ui_config;
        if (updateDto.status !== undefined) formDesign.status = String(updateDto.status);

        const saved = await this.logicFlowRepository.save(formDesign);
        await this.syncLinkedCrudPage(saved);
        return saved;
    }

    // 修改状态
    async updateStatus(id: number, status: string) {
        const formDesign = await this.logicFlowRepository.findOneBy({ id });
        if (!formDesign) {
            throw new HttpException('未找到表单设计', 404);
        }
        formDesign.status = status;
        const saved = await this.logicFlowRepository.save(formDesign);
        await this.syncLinkedCrudPage(saved, true);
        return saved;
    }

    /**
     * 将表单设计器精修保存后的 schema / ui_config / 状态双向同步回关联的 CrudPage
     */
    private async syncLinkedCrudPage(formDesign: FormDesign, statusOnly = false): Promise<void> {
        try {
            const linkedPages = await this.crudPageRepository.find({
                where: { formDesignId: Number(formDesign.id) },
            });
            if (!linkedPages.length) return;

            let parsedSchema: any[] | null = null;
            if (!statusOnly && formDesign.schema) {
                if (typeof formDesign.schema === 'string') {
                    try {
                        const raw = JSON.parse(formDesign.schema);
                        if (Array.isArray(raw)) parsedSchema = raw;
                    } catch {
                        parsedSchema = null;
                    }
                } else if (Array.isArray(formDesign.schema)) {
                    parsedSchema = formDesign.schema;
                }
            }

            const uiSrc =
                formDesign.ui_config && typeof formDesign.ui_config === 'object' ? formDesign.ui_config : {};

            for (const page of linkedPages) {
                if (formDesign.status !== undefined && formDesign.status !== null) {
                    page.status = String(formDesign.status);
                }

                if (!statusOnly) {
                    if (formDesign.name) page.name = formDesign.name;
                    if (formDesign.description) page.description = formDesign.description;

                    if (parsedSchema) {
                        page.formSchema = parsedSchema;
                        page.fieldsIr = syncFieldsIrFromFormSchema(parsedSchema, page.fieldsIr);
                    }

                    const prevUi = page.uiConfig && typeof page.uiConfig === 'object' ? page.uiConfig : {};
                    const rawWidth = String(uiSrc.labelWidth ?? prevUi.labelWidth ?? '100').replace(/px$/i, '');
                    const numWidth = Number(rawWidth) || 100;
                    const fallbackLayout = (prevUi.layoutMode as 'flat' | 'card' | 'tabs') || 'flat';
                    const resolvedLayout =
                        uiSrc.layoutMode && ['flat', 'card', 'tabs'].includes(uiSrc.layoutMode)
                            ? uiSrc.layoutMode
                            : parsedSchema
                              ? inferLayoutModeFromSchema(parsedSchema, fallbackLayout)
                              : fallbackLayout;

                    page.uiConfig = {
                        ...prevUi,
                        labelWidth: `${numWidth}px`,
                        labelPosition: uiSrc.labelPosition || prevUi.labelPosition || 'right',
                        size: uiSrc.size || prevUi.size || 'default',
                        dialogWidth: prevUi.dialogWidth || '740px',
                        layoutMode: resolvedLayout,
                    };
                }

                await this.crudPageRepository.save(page);
            }
        } catch (err: any) {
            this.logger.warn(`同步表单精修到低代码页面失败 (formDesignId=${formDesign.id}): ${err?.message || err}`);
        }
    }

    async remove(id: number) {
        // 根据id 查询是否存在，并且是启用状态的时候不能删除
        const formDesign = await this.logicFlowRepository.findOneBy({ id });
        if (!formDesign) {
            throw new BadRequestException('未找到表单设计');
        }
        if (formDesign.status == '1') {
            throw new BadRequestException('启用状态的表单不能删除');
        }
        await this.logicFlowRepository.delete(id);
        // if (result.affected === 0) {
        //     throw new HttpException('没找到流程', 404);
        // }
    }
}
