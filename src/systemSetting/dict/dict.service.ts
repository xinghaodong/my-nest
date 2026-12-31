import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { BaseService } from '../../common/services/base.service';
import { SysDictType } from './entities/dict-type.entity';
import { SysDictData } from './entities/dict-data.entity';
import {
    CreateDictDataDto,
    CreateDictTypeDto,
    QueryDictDataDto,
    QueryDictTypeDto,
    UpdateDictDataDto,
    UpdateDictTypeDto,
} from './dto/dict.dto';
import { Menu } from '../../menus/entities/menu.entity';
import { MenusService } from '../../menus/menus.service';

export interface DictOptionItem {
    id: number;
    dictType: string;
    label: string;
    value: string;
    dictLabel: string;
    dictValue: string;
    tagType?: string;
    isDefault: boolean;
}

@Injectable()
export class DictService extends BaseService<SysDictType> implements OnModuleInit {
    private readonly logger = new Logger(DictService.name);

    constructor(
        @InjectRepository(SysDictType)
        private readonly dictTypeRepo: Repository<SysDictType>,
        @InjectRepository(SysDictData)
        private readonly dictDataRepo: Repository<SysDictData>,
        @InjectRepository(Menu)
        private readonly menuRepo: Repository<Menu>,
        private readonly menusService: MenusService,
        private readonly dataSource: DataSource,
    ) {
        super(dictTypeRepo);
    }

    async onModuleInit(): Promise<void> {
        await this.ensureDictMenu();
        await this.seedDefaultDictsIfEmpty();
    }

    private async ensureDictMenu(): Promise<void> {
        try {
            if (typeof this.menuRepo?.findOne !== 'function') return;
            const existing = await this.menuRepo.findOne({ where: { code: 'sys_dict' } });
            if (existing) return;

            const systemSettingMenu = await this.menuRepo.findOne({
                where: [{ name: '系统设置' }, { code: 'systemSetting' }, { code: 'system' }],
            });

            await this.menusService.create({
                name: '数据字典',
                url: 'dictManagement',
                component: 'systemSetting/dictManagement',
                icon: 'Collection',
                sorts: 60,
                code: 'sys_dict',
                menutype: '1',
                vuepage: '1',
                isscreen: '1',
                keepalive: '1',
                parentId: systemSettingMenu?.id ?? null,
            } as any);
        } catch (err: any) {
            this.logger.warn(`初始化「数据字典」菜单失败: ${err?.message || err}`);
        }
    }

    private async seedDefaultDictsIfEmpty(): Promise<void> {
        try {
            if (typeof this.dictTypeRepo?.count !== 'function') return;
            const count = await this.dictTypeRepo.count();
            if (count > 0) return;

            const seedTypes = [
                { dictName: '系统通用状态', dictType: 'sys_normal_disable', status: '1', remark: '通用启用/停用状态字典' },
                { dictName: '系统是否选项', dictType: 'sys_yes_no', status: '1', remark: '通用是/否选项字典' },
                { dictName: '任务优先级', dictType: 'sys_priority_level', status: '1', remark: '通用工单与任务优先级字典' },
            ];
            await this.dictTypeRepo.save(seedTypes.map(item => this.dictTypeRepo.create(item)));

            const seedData = [
                { dictType: 'sys_normal_disable', dictLabel: '正常', dictValue: '1', tagType: 'success', sort: 1, status: '1', isDefault: '1' },
                { dictType: 'sys_normal_disable', dictLabel: '停用', dictValue: '0', tagType: 'info', sort: 2, status: '1', isDefault: '0' },
                { dictType: 'sys_yes_no', dictLabel: '是', dictValue: '1', tagType: 'success', sort: 1, status: '1', isDefault: '1' },
                { dictType: 'sys_yes_no', dictLabel: '否', dictValue: '0', tagType: 'info', sort: 2, status: '1', isDefault: '0' },
                { dictType: 'sys_priority_level', dictLabel: '高', dictValue: 'high', tagType: 'danger', sort: 1, status: '1', isDefault: '0' },
                { dictType: 'sys_priority_level', dictLabel: '中', dictValue: 'medium', tagType: 'warning', sort: 2, status: '1', isDefault: '1' },
                { dictType: 'sys_priority_level', dictLabel: '低', dictValue: 'low', tagType: 'info', sort: 3, status: '1', isDefault: '0' },
            ];
            await this.dictDataRepo.save(seedData.map(item => this.dictDataRepo.create(item)));
        } catch (err: any) {
            this.logger.warn(`预置默认数据字典失败: ${err?.message || err}`);
        }
    }

    async listTypes(query: QueryDictTypeDto) {
        return await this.findPage(query, {
            alias: 'dictType',
            likeFields: ['dictName', 'dictType'],
            exactFields: ['status'],
            searchFields: ['dictName', 'dictType', 'remark'],
            defaultOrder: { 'dictType.id': 'DESC' },
        });
    }

    async listAllEnabledTypes(): Promise<SysDictType[]> {
        return await this.dictTypeRepo.find({
            where: { status: '1' },
            order: { id: 'ASC' },
        });
    }

    async createType(dto: CreateDictTypeDto): Promise<SysDictType> {
        const cleanCode = dto.dictType.trim();
        const exists = await this.dictTypeRepo.findOne({ where: { dictType: cleanCode } });
        if (exists) {
            throw new BadRequestException(`字典编码 "${cleanCode}" 已存在`);
        }
        const entity = this.dictTypeRepo.create({
            dictName: dto.dictName.trim(),
            dictType: cleanCode,
            status: dto.status ?? '1',
            remark: dto.remark?.trim() || '',
        });
        return await this.dictTypeRepo.save(entity);
    }

    async updateType(dto: UpdateDictTypeDto): Promise<SysDictType> {
        const entity = await this.dictTypeRepo.findOne({ where: { id: dto.id } });
        if (!entity) {
            throw new NotFoundException(`未找到 ID 为 ${dto.id} 的字典类型`);
        }

        const oldCode = entity.dictType;
        const nextCode = dto.dictType ? dto.dictType.trim() : oldCode;
        if (nextCode !== oldCode) {
            const conflict = await this.dictTypeRepo.findOne({ where: { dictType: nextCode } });
            if (conflict && conflict.id !== entity.id) {
                throw new BadRequestException(`字典编码 "${nextCode}" 已被占用`);
            }
        }

        if (typeof dto.dictName === 'string' && dto.dictName.trim()) entity.dictName = dto.dictName.trim();
        entity.dictType = nextCode;
        if (dto.status !== undefined && dto.status !== null) entity.status = String(dto.status);
        if (dto.remark !== undefined) entity.remark = typeof dto.remark === 'string' ? dto.remark.trim() : '';

        return await this.dataSource.transaction(async manager => {
            const saved = await manager.save(SysDictType, entity);
            if (nextCode !== oldCode) {
                await manager.update(SysDictData, { dictType: oldCode }, { dictType: nextCode });
            }
            return saved;
        });
    }

    async deleteType(id: number): Promise<{ deleted: boolean; id: number }> {
        const entity = await this.dictTypeRepo.findOne({ where: { id } });
        if (!entity) {
            throw new NotFoundException(`未找到 ID 为 ${id} 的字典类型`);
        }
        await this.dataSource.transaction(async manager => {
            await manager.delete(SysDictData, { dictType: entity.dictType });
            await manager.delete(SysDictType, { id: entity.id });
        });
        return { deleted: true, id: entity.id };
    }

    async listData(query: QueryDictDataDto) {
        const page = Math.max(1, Number(query.page ?? query.pageNum) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 10));
        const qb = this.dictDataRepo.createQueryBuilder('item');

        if (query.dictType?.trim()) {
            qb.andWhere('item.dictType = :dictType', { dictType: query.dictType.trim() });
        }
        if (query.dictLabel?.trim()) {
            qb.andWhere('item.dictLabel ILIKE :dictLabel', { dictLabel: `%${query.dictLabel.trim()}%` });
        }
        if (query.status !== undefined && query.status !== null && query.status !== '') {
            qb.andWhere('item.status = :status', { status: String(query.status) });
        }

        qb.orderBy('item.sort', 'ASC')
            .addOrderBy('item.id', 'ASC')
            .skip((page - 1) * pageSize)
            .take(pageSize);

        const [list, total] = await qb.getManyAndCount();
        return { list, total, page, pageSize };
    }

    async getDataByType(dictType: string): Promise<DictOptionItem[]> {
        const cleanType = typeof dictType === 'string' ? dictType.trim() : '';
        if (!cleanType) return [];

        const typeEntity = await this.dictTypeRepo.findOne({ where: { dictType: cleanType } });
        if (!typeEntity || typeEntity.status !== '1') return [];

        const rows = await this.dictDataRepo.find({
            where: { dictType: cleanType, status: '1' },
            order: { sort: 'ASC', id: 'ASC' },
        });
        return rows.map(r => this.toDictOptionItem(r));
    }

    async getBatchDataByTypes(dictTypes: string[] = []): Promise<Record<string, DictOptionItem[]>> {
        const cleanTypes = Array.from(
            new Set(
                (dictTypes || [])
                    .map(t => (typeof t === 'string' ? t.trim() : ''))
                    .filter(Boolean),
            ),
        );
        if (cleanTypes.length === 0) return {};

        const enabledTypes = await this.dictTypeRepo.find({
            where: { dictType: In(cleanTypes), status: '1' },
        });
        const enabledSet = new Set(enabledTypes.map(t => t.dictType));
        const result: Record<string, DictOptionItem[]> = {};
        cleanTypes.forEach(t => {
            result[t] = [];
        });
        if (enabledSet.size === 0) return result;

        const rows = await this.dictDataRepo.find({
            where: { dictType: In(Array.from(enabledSet)), status: '1' },
            order: { sort: 'ASC', id: 'ASC' },
        });

        for (const row of rows) {
            if (!result[row.dictType]) result[row.dictType] = [];
            result[row.dictType].push(this.toDictOptionItem(row));
        }
        return result;
    }

    async createData(dto: CreateDictDataDto): Promise<SysDictData> {
        const cleanType = dto.dictType.trim();
        const typeEntity = await this.dictTypeRepo.findOne({ where: { dictType: cleanType } });
        if (!typeEntity) {
            throw new BadRequestException(`所属字典类型 "${cleanType}" 不存在`);
        }
        const cleanVal = dto.dictValue.trim();
        const dup = await this.dictDataRepo.findOne({
            where: { dictType: cleanType, dictValue: cleanVal },
        });
        if (dup) {
            throw new BadRequestException(`字典 "${cleanType}" 中已存在键值 "${cleanVal}"`);
        }

        const entity = this.dictDataRepo.create({
            dictType: cleanType,
            dictLabel: dto.dictLabel.trim(),
            dictValue: cleanVal,
            tagType: dto.tagType || undefined,
            sort: dto.sort ?? 0,
            status: dto.status ?? '1',
            isDefault: dto.isDefault ?? '0',
            remark: dto.remark?.trim() || '',
        });
        return await this.dictDataRepo.save(entity);
    }

    async updateData(dto: UpdateDictDataDto): Promise<SysDictData> {
        const entity = await this.dictDataRepo.findOne({ where: { id: dto.id } });
        if (!entity) {
            throw new NotFoundException(`未找到 ID 为 ${dto.id} 的字典项`);
        }
        if (typeof dto.dictValue === 'string' && dto.dictValue.trim() !== entity.dictValue) {
            const cleanVal = dto.dictValue.trim();
            const dup = await this.dictDataRepo.findOne({
                where: { dictType: entity.dictType, dictValue: cleanVal },
            });
            if (dup && dup.id !== entity.id) {
                throw new BadRequestException(`字典 "${entity.dictType}" 中已存在键值 "${cleanVal}"`);
            }
            entity.dictValue = cleanVal;
        }
        if (typeof dto.dictLabel === 'string' && dto.dictLabel.trim()) entity.dictLabel = dto.dictLabel.trim();
        if (dto.tagType !== undefined) {
            entity.tagType = typeof dto.tagType === 'string' && dto.tagType.trim() ? dto.tagType.trim() : (null as any);
        }
        if (dto.sort !== undefined && dto.sort !== null) entity.sort = dto.sort;
        if (dto.status !== undefined && dto.status !== null) entity.status = String(dto.status);
        if (dto.isDefault !== undefined && dto.isDefault !== null) entity.isDefault = String(dto.isDefault);
        if (dto.remark !== undefined) entity.remark = typeof dto.remark === 'string' ? dto.remark.trim() : '';

        return await this.dictDataRepo.save(entity);
    }

    async deleteData(id: number): Promise<{ deleted: boolean; id: number }> {
        const result = await this.dictDataRepo.delete(id);
        if (!result.affected) {
            throw new NotFoundException(`未找到 ID 为 ${id} 的字典项`);
        }
        return { deleted: true, id };
    }

    private toDictOptionItem(row: SysDictData): DictOptionItem {
        return {
            id: row.id,
            dictType: row.dictType,
            label: row.dictLabel,
            value: row.dictValue,
            dictLabel: row.dictLabel,
            dictValue: row.dictValue,
            tagType: row.tagType || undefined,
            isDefault: row.isDefault === '1',
        };
    }
}
