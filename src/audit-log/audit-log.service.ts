import { ForbiddenException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { BaseService } from '../common/services/base.service';
import { RequestUserContext } from '../common/data-scope/data-scope.service';
import { PageResult } from '../common/dto/pagination-query.dto';
import { RedisService } from '../common/redis/redis.service';
import { Menu } from '../menus/entities/menu.entity';
import { InternalUser } from '../internalusers/entities/internaluser.entity';
import { CrudPage } from '../lowcode-crud/entities/crud-page.entity';
import { AuditBizLookup } from './audit-log.decorator';
import { AuditLogStatus, SysAuditLog } from './entities/audit-log.entity';
import { QueryAuditLogDto } from './dto/query-audit-log.dto';

export interface BizAuditHint {
    type: AuditBizLookup;
    label?: string | null;
    id?: number | null;
    code?: string | null;
}

/** @deprecated 兼容保留旧类型别名 */
export type CrudPageAuditHint = Partial<BizAuditHint> & {
    name?: string | null;
    pageId?: number | null;
    pageCode?: string | null;
};

interface BizLookupSpec {
    entity: string;
    labelField: string;
    fallbackLabelField?: string;
    idField: string;
    codeField?: string;
}

const BIZ_LOOKUP_REGISTRY: Record<AuditBizLookup, BizLookupSpec> = {
    crudPage: { entity: 'CrudPage', labelField: 'name', idField: 'id', codeField: 'code' },
    menu: { entity: 'Menu', labelField: 'name', idField: 'id', codeField: 'code' },
    internalUser: {
        entity: 'InternalUser',
        labelField: 'username',
        fallbackLabelField: 'name',
        idField: 'id',
    },
    role: { entity: 'Role', labelField: 'name', idField: 'id' },
    org: { entity: 'OrgManagement', labelField: 'organame', idField: 'organid' },
    dictType: { entity: 'SysDictType', labelField: 'dictName', idField: 'id', codeField: 'dictType' },
    dictData: { entity: 'SysDictData', labelField: 'dictLabel', idField: 'id' },
    formDesign: { entity: 'FormDesign', labelField: 'name', idField: 'id' },
    logicFlow: { entity: 'LogicFlow', labelField: 'name', idField: 'id' },
    approvalInstance: { entity: 'ApprovalInstance', labelField: 'title', idField: 'id' },
};

export interface CreateAuditLogInput {
    operatorId?: number | null;
    operatorName?: string | null;
    module: string;
    action: string;
    method: string;
    path: string;
    targetId?: string | null;
    requestPayload?: string | null;
    status: AuditLogStatus;
    errorMessage?: string | null;
    ip?: string | null;
    durationMs?: number;
    bizHint?: BizAuditHint | null;
    crudHint?: CrudPageAuditHint | null;
}

@Injectable()
export class AuditLogService extends BaseService<SysAuditLog> implements OnModuleInit {
    private readonly logger = new Logger(AuditLogService.name);

    constructor(
        @InjectRepository(SysAuditLog)
        private readonly auditRepo: Repository<SysAuditLog>,
        @Optional()
        @InjectRepository(Menu)
        private readonly menuRepo?: Repository<Menu>,
        @Optional()
        @InjectRepository(InternalUser)
        private readonly userRepo?: Repository<InternalUser>,
        @Optional()
        private readonly redisService?: RedisService,
        @Optional()
        @InjectRepository(CrudPage)
        private readonly crudPageRepo?: Repository<CrudPage>,
        @Optional()
        @InjectDataSource()
        private readonly dataSource?: DataSource,
    ) {
        super(auditRepo);
    }

    async onModuleInit(): Promise<void> {
        await this.ensureAuditLogMenu();
    }

    /**
     * 幂等确保「系统设置」下存在「操作审计日志」菜单，并自动授权给管理员角色
     */
    private async ensureAuditLogMenu(): Promise<void> {
        if (!this.menuRepo) return;
        try {
            const exists = await this.menuRepo.findOne({ where: { code: 'auditLog' } });
            if (exists) return;

            let parentId: number | null = null;
            const siblingMenu = await this.menuRepo
                .createQueryBuilder('menu')
                .where('menu.component IN (:...comps)', {
                    comps: [
                        'systemSetting/menuResource',
                        'systemSetting/roleManagement',
                        'systemSetting/internalusers',
                    ],
                })
                .orWhere('menu.url IN (:...urls)', {
                    urls: ['menuResource', 'roleManagement', 'internalusers'],
                })
                .getOne();

            if (siblingMenu?.parentId) {
                parentId = Number(siblingMenu.parentId);
            } else {
                const parentMenu = await this.menuRepo.findOne({
                    where: [{ code: 'systemSetting' }, { code: 'xtgl' }, { name: '系统设置' }],
                });
                parentId = parentMenu?.id ? Number(parentMenu.id) : null;
            }

            if (!parentId) return;

            const created = await this.menuRepo.save(
                this.menuRepo.create({
                    name: '操作审计日志',
                    url: 'auditLog',
                    parentId,
                    component: 'systemSetting/auditLog',
                    icon: 'DocumentChecked',
                    keepalive: '0',
                    vuepage: '1',
                    sorts: 99,
                    code: 'auditLog',
                    menutype: '1',
                    isscreen: '1',
                }),
            );

            await this.menuRepo.query(
                `INSERT INTO role_menus_menu ("roleId", "menuId")
                 SELECT id, $1 FROM role
                 WHERE COALESCE(states, 1) != 0
                   AND (states = 2 OR name LIKE '%管理员%' OR LOWER(name) LIKE '%admin%')
                 ON CONFLICT DO NOTHING`,
                [created.id],
            );

            if (this.redisService) {
                await this.redisService.delPattern('menus:*');
            }
            this.logger.log(`已自动注册系统设置菜单「操作审计日志」(id=${created.id})`);
        } catch (err: any) {
            this.logger.warn(`自动注册「操作审计日志」菜单跳过: ${err?.message || err}`);
        }
    }

    /**
     * 校验当前用户是否具备管理员角色，防止非管理员直接查询全局审计日志
     */
    async assertAdminAccess(currentUser?: RequestUserContext): Promise<void> {
        const userId = Number(currentUser?.userId || 0);
        if (!Number.isInteger(userId) || userId <= 0 || !this.userRepo) {
            throw new ForbiddenException('仅管理员角色可查看操作审计日志');
        }

        const user = await this.userRepo.findOne({
            where: { id: userId },
            relations: ['roles'],
        });

        const activeRoles = Array.isArray(user?.roles)
            ? user.roles.filter(role => role && Number(role.states ?? 1) !== 0)
            : [];

        const isAdmin = activeRoles.some(role => {
            const roleName = String(role.name || '');
            return (
                Number(role.states) === 2 ||
                roleName === '超级管理员' ||
                roleName.includes('管理员') ||
                roleName.toLowerCase().includes('admin')
            );
        });

        if (!isAdmin) {
            throw new ForbiddenException('仅管理员角色可查看操作审计日志');
        }
    }

    /**
     * 统一表驱动解析业务对象名称（优先复用显式传入名称，缺失时按实体映射轻量查库）
     */
    async resolveBizLabel(hint?: BizAuditHint | null): Promise<string | null> {
        if (!hint) return null;
        const explicitLabel = typeof hint.label === 'string' ? hint.label.trim() : '';
        if (explicitLabel) {
            return explicitLabel;
        }

        const spec = BIZ_LOOKUP_REGISTRY[hint.type];
        if (!spec) return null;

        const targetId = Number(hint.id);
        const targetCode = typeof hint.code === 'string' ? hint.code.trim() : '';
        const hasId = Number.isInteger(targetId) && targetId > 0;
        const hasCode = Boolean(spec.codeField && targetCode);

        const repo = this.getLookupRepository(hint.type, spec.entity);
        if (repo && (hasId || hasCode)) {
            try {
                const selectCols = Array.from(
                    new Set(
                        [spec.idField, spec.labelField, spec.fallbackLabelField, spec.codeField].filter(Boolean),
                    ),
                );
                const where = hasId ? { [spec.idField]: targetId } : { [spec.codeField!]: targetCode };
                const row = await repo.findOne({ where, select: selectCols });
                const resolved =
                    row?.[spec.labelField] ||
                    (spec.fallbackLabelField ? row?.[spec.fallbackLabelField] : null);
                if (resolved) {
                    return String(resolved).trim();
                }
            } catch (err: any) {
                this.logger.warn(`解析审计业务对象名称失败 (${hint.type}): ${err?.message || err}`);
            }
        }

        if (targetCode) return targetCode;
        if (hasId) return `#${targetId}`;
        return null;
    }

    /**
     * 兼容方法：解析低代码台账名称
     */
    async resolveCrudPageLabel(hint?: CrudPageAuditHint | null): Promise<string | null> {
        if (!hint) return null;
        return this.resolveBizLabel({
            type: hint.type || 'crudPage',
            label: hint.label ?? hint.name ?? null,
            id: hint.id ?? hint.pageId ?? null,
            code: hint.code ?? hint.pageCode ?? null,
        });
    }

    private getLookupRepository(type: AuditBizLookup, entityName: string): Repository<any> | null {
        if (type === 'crudPage' && this.crudPageRepo) {
            return this.crudPageRepo;
        }
        if (type === 'menu' && this.menuRepo) {
            return this.menuRepo;
        }
        if (type === 'internalUser' && this.userRepo) {
            return this.userRepo;
        }
        if (this.dataSource && typeof this.dataSource.getRepository === 'function') {
            return this.dataSource.getRepository(entityName);
        }
        return null;
    }

    /**
     * 异步安全落库单条审计日志（失败仅记日志，绝不阻断业务请求）
     */
    async record(entry: CreateAuditLogInput): Promise<void> {
        try {
            let finalAction = entry.action;
            const hint: BizAuditHint | null = entry.bizHint
                ? entry.bizHint
                : entry.crudHint
                  ? {
                        type: entry.crudHint.type || 'crudPage',
                        label: entry.crudHint.label ?? entry.crudHint.name ?? null,
                        id: entry.crudHint.id ?? entry.crudHint.pageId ?? null,
                        code: entry.crudHint.code ?? entry.crudHint.pageCode ?? null,
                    }
                  : null;

            if (hint) {
                const bizLabel = await this.resolveBizLabel(hint);
                if (bizLabel) {
                    const candidate = `${entry.action} · ${bizLabel}`;
                    finalAction = candidate.length > 128 ? `${candidate.slice(0, 125)}...` : candidate;
                }
            }

            const entity = this.auditRepo.create({
                operatorId: entry.operatorId ?? null,
                operatorName: entry.operatorName ?? null,
                module: entry.module,
                action: finalAction,
                method: entry.method,
                path: entry.path,
                targetId: entry.targetId ?? null,
                requestPayload: entry.requestPayload ?? null,
                status: entry.status,
                errorMessage: entry.errorMessage ?? null,
                ip: entry.ip ?? null,
                durationMs: Number.isFinite(entry.durationMs) ? Math.max(0, Math.round(entry.durationMs!)) : 0,
            });
            await this.auditRepo.save(entity);
        } catch (err: any) {
            this.logger.warn(`写入操作审计日志失败: ${err?.message || err}`);
        }
    }

    /**
     * 管理员分页查询操作审计日志
     */
    async findPageLogs(
        query: QueryAuditLogDto,
        currentUser?: RequestUserContext,
    ): Promise<PageResult<SysAuditLog>> {
        await this.assertAdminAccess(currentUser);

        return this.findPage(query, {
            alias: 'audit',
            likeFields: ['operatorName', 'action', 'path', 'targetId'],
            exactFields: ['module', 'status', 'method'],
            searchFields: ['operatorName', 'module', 'action', 'path', 'targetId', 'errorMessage'],
            dateFields: 'created_at',
            defaultOrder: { 'audit.id': 'DESC' },
        });
    }

    /**
     * 获取已有审计日志模块筛选列表
     */
    async getModuleOptions(currentUser?: RequestUserContext): Promise<string[]> {
        await this.assertAdminAccess(currentUser);

        const rows = await this.auditRepo
            .createQueryBuilder('audit')
            .select('DISTINCT audit.module', 'module')
            .orderBy('audit.module', 'ASC')
            .getRawMany();

        return rows.map(r => r.module).filter(Boolean);
    }
}
