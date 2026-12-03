import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { RedisService } from '../redis/redis.service';

/**
 * 角色数据权限范围枚举：
 * - `'1'`：全部数据权限（全局可见，不受部门/个人限制）
 * - `'2'`：本部门及以下数据权限（包含当前所属部门及所有下级子部门）
 * - `'3'`：仅本部门数据权限（仅包含当前所属部门）
 * - `'4'`：仅本人数据权限（安全默认，仅可查看本人创建的数据）
 * - `'5'`：自定义部门数据权限（预留扩展位）
 */
export type DataScopeType = '1' | '2' | '3' | '4' | '5';

/**
 * 请求上下文中携带的当前登录人身份（由 JwtStrategy 注入到 req.user）
 */
export interface RequestUserContext {
    /** 当前用户主键 ID */
    userId?: number;
    /** 当前用户登录账号（用于兼容历史无 createdById 仅存 createdBy 用户名的数据） */
    username?: string;
}

/**
 * 解析后的用户有效数据权限上下文（多角色取并集、含部门树展开结果）
 */
export interface UserDataScopeContext {
    /** 当前用户 ID（未识别时为 0） */
    userId: number;
    /** 当前用户账号 */
    username?: string;
    /** 当前用户所属主组织/部门 ID（来自 InternalUser.organid） */
    organid: number | null;
    /** 是否拥有超级管理员角色（超管可穿透查看与操作所有记录） */
    isSuperAdmin: boolean;
    /** 是否具备全表数据读取权限（超管或任一有效角色为 '1'） */
    isAll: boolean;
    /** 允许查看的组织/部门 ID 集合（由 '2' 部门树展开或 '3' 本部门聚合生成） */
    deptIds: number[];
    /** 是否退化为仅本人数据权限（即既非全局、又无有效部门集合） */
    selfOnly: boolean;
    /** 当前用户所有生效角色聚合后的数据范围集合 */
    effectiveScopes: DataScopeType[];
}

/**
 * QueryBuilder 注入数据权限过滤时的字段映射配置
 */
export interface ApplyDataScopeOptions {
    /** SQL 查询主表别名，未传时默认取 qb.alias 或 'record' */
    alias?: string;
    /** 创建人 ID 字段名（实体属性名），默认 'createdById' */
    ownerIdCol?: string;
    /** 创建人账号字段名（兼容老数据兜底），默认 'createdBy' */
    ownerNameCol?: string;
    /** 所属部门 ID 字段名，传 null 表示该表不按部门隔离，默认 'deptId' */
    deptIdCol?: string | null;
    /** 模块是否为“全员共享只读”模式；为 true 时跳过读过滤，但写操作仍受所有权限制 */
    isPublicReadonly?: boolean;
}

/** 合法的数据范围枚举白名单 */
const VALID_SCOPES = new Set<DataScopeType>(['1', '2', '3', '4', '5']);
/** Redis 用户数据范围缓存键前缀（实际键名如 auth:datascope:10） */
const DATA_SCOPE_CACHE_PREFIX = 'auth:datascope:';
/** Redis 缓存过期时间（秒），角色/组织/用户变更时会主动提前淘汰 */
const DATA_SCOPE_CACHE_TTL_SECONDS = 300;

@Injectable()
export class DataScopeService {
    private readonly logger = new Logger(DataScopeService.name);

    constructor(
        @Optional()
        @InjectDataSource()
        private readonly dataSource?: DataSource,
        @Optional()
        private readonly redisService?: RedisService,
    ) {}

    /**
     * 解析用户有效数据权限上下文（支持多角色并集、部门子树展开及 Redis 短缓存）
     */
    async resolveUserScopeContext(currentUser?: RequestUserContext): Promise<UserDataScopeContext> {
        const userId = Number(currentUser?.userId || 0);
        const username = typeof currentUser?.username === 'string' ? currentUser.username.trim() : undefined;

        if (!Number.isInteger(userId) || userId <= 0) {
            return this.buildSafeSelfContext(0, username, null, false);
        }

        const cacheKey = `${DATA_SCOPE_CACHE_PREFIX}${userId}`;
        if (this.redisService) {
            const cached = await this.redisService.getJson<UserDataScopeContext>(cacheKey);
            if (cached && Number(cached.userId) === userId) {
                return {
                    ...cached,
                    username: username || cached.username,
                };
            }
        }

        if (!this.dataSource || typeof this.dataSource.getRepository !== 'function') {
            return this.buildSafeSelfContext(userId, username, null, false);
        }

        try {
            const userRepo = this.dataSource.getRepository('InternalUser') as any;
            const user = await userRepo.findOne({
                where: { id: userId },
                relations: ['roles'],
            });

            if (!user) {
                return this.buildSafeSelfContext(userId, username, null, false);
            }

            const organid = user.organid ? Number(user.organid) : null;
            // states === 0 为禁用角色；states === 1（启用）与 states === 2（内置保护超管角色）均视为有效
            const activeRoles = Array.isArray(user.roles)
                ? user.roles.filter(role => role && Number(role.states ?? 1) !== 0)
                : [];

            const isSuperAdmin = activeRoles.some(role => role.name === '超级管理员');
            const scopeSet = new Set<DataScopeType>();
            if (isSuperAdmin) {
                scopeSet.add('1');
            }
            for (const role of activeRoles) {
                const rawScope = String(role.dataScope || '4') as DataScopeType;
                scopeSet.add(VALID_SCOPES.has(rawScope) ? rawScope : '4');
            }
            if (scopeSet.size === 0) {
                scopeSet.add('4');
            }

            const effectiveScopes = Array.from(scopeSet);
            let ctx: UserDataScopeContext;

            if (isSuperAdmin || scopeSet.has('1')) {
                ctx = {
                    userId,
                    username: username || user.username,
                    organid,
                    isSuperAdmin,
                    isAll: true,
                    deptIds: [],
                    selfOnly: false,
                    effectiveScopes,
                };
            } else {
                const deptIdSet = new Set<number>();
                if (scopeSet.has('2') && organid) {
                    const descendantIds = await this.collectDeptAndDescendants(organid);
                    descendantIds.forEach(id => deptIdSet.add(id));
                }
                if (scopeSet.has('3') && organid) {
                    deptIdSet.add(organid);
                }

                const deptIds = Array.from(deptIdSet).sort((a, b) => a - b);
                ctx = {
                    userId,
                    username: username || user.username,
                    organid,
                    isSuperAdmin: false,
                    isAll: false,
                    deptIds,
                    selfOnly: deptIds.length === 0,
                    effectiveScopes,
                };
            }

            if (this.redisService) {
                await this.redisService.setJson(cacheKey, ctx, DATA_SCOPE_CACHE_TTL_SECONDS);
            }
            return ctx;
        } catch (err: any) {
            this.logger.warn(`解析用户数据权限失败 (userId=${userId})，自动降级为仅本人: ${err?.message || err}`);
            return this.buildSafeSelfContext(userId, username, null, false);
        }
    }

    /**
     * 为 TypeORM QueryBuilder 注入行级数据权限过滤条件（全参数化防注入）
     */
    applyDataScope<T extends ObjectLiteral>(
        qb: SelectQueryBuilder<T>,
        scopeContext: UserDataScopeContext,
        options: ApplyDataScopeOptions = {},
    ): SelectQueryBuilder<T> {
        if (options.isPublicReadonly || scopeContext.isAll) {
            return qb;
        }

        const alias = options.alias || qb.alias || 'record';
        const ownerIdCol = options.ownerIdCol || 'createdById';
        const ownerNameCol = options.ownerNameCol || 'createdBy';
        const deptIdCol = options.deptIdCol === undefined ? 'deptId' : options.deptIdCol;

        const { clause: ownerClause, params: ownerParams } = this.buildOwnerPredicate(
            alias,
            ownerIdCol,
            ownerNameCol,
            scopeContext.userId,
            scopeContext.username,
        );

        if (deptIdCol && Array.isArray(scopeContext.deptIds) && scopeContext.deptIds.length > 0) {
            qb.andWhere(`(${alias}.${deptIdCol} IN (:...dsDeptIds) OR ${ownerClause})`, {
                dsDeptIds: scopeContext.deptIds,
                ...ownerParams,
            });
            return qb;
        }

        qb.andWhere(`(${ownerClause})`, ownerParams);
        return qb;
    }

    /**
     * 判断当前用户是否有权查看指定业务记录（常用于单条详情校验）
     */
    canViewRecord(
        record: { createdById?: number | null; createdBy?: string | null; deptId?: number | null },
        scopeContext: UserDataScopeContext,
        isPublicReadonly = false,
    ): boolean {
        if (isPublicReadonly || scopeContext.isAll || scopeContext.isSuperAdmin) {
            return true;
        }
        if (this.isRecordOwner(record, { userId: scopeContext.userId, username: scopeContext.username })) {
            return true;
        }
        if (record.deptId && scopeContext.deptIds.includes(Number(record.deptId))) {
            return true;
        }
        return false;
    }

    /**
     * 判断当前用户是否拥有记录操作权（写/删除/发起审批：仅创建人本人或超级管理员）
     */
    canOperateRecord(
        record: { createdById?: number | null; createdBy?: string | null },
        currentUser: RequestUserContext | undefined,
        scopeContext: UserDataScopeContext,
    ): boolean {
        if (scopeContext.isSuperAdmin) {
            return true;
        }
        // 兼容无归属的历史系统种子数据
        if (!record.createdById && (!record.createdBy || record.createdBy === 'system')) {
            return true;
        }
        return this.isRecordOwner(record, currentUser);
    }

    /**
     * 断言记录操作权限，无权时抛出 ForbiddenException
     */
    assertRecordOwnership(
        record: { createdById?: number | null; createdBy?: string | null },
        currentUser: RequestUserContext | undefined,
        scopeContext: UserDataScopeContext,
        actionLabel = '操作',
    ): void {
        if (this.canOperateRecord(record, currentUser, scopeContext)) {
            return;
        }
        const ownerHint = record.createdBy ? ` (${record.createdBy})` : '';
        throw new ForbiddenException(`仅记录创建人${ownerHint}或超级管理员有权${actionLabel}该记录`);
    }

    /**
     * 淘汰单个用户的数据权限缓存（用户改部门/改角色时调用）
     */
    async invalidateUserCache(userId?: number): Promise<void> {
        if (!this.redisService || !userId) return;
        await this.redisService.del(`${DATA_SCOPE_CACHE_PREFIX}${Number(userId)}`);
    }

    /**
     * 淘汰全量数据权限缓存（角色 dataScope/状态变更或组织树变更时调用）
     */
    async invalidateAllCache(): Promise<void> {
        if (!this.redisService) return;
        await this.redisService.delPattern(`${DATA_SCOPE_CACHE_PREFIX}*`);
    }

    private isRecordOwner(
        record: { createdById?: number | null; createdBy?: string | null },
        currentUser?: RequestUserContext,
    ): boolean {
        const userId = Number(currentUser?.userId || 0);
        const username = typeof currentUser?.username === 'string' ? currentUser.username.trim() : '';

        if (record.createdById && userId > 0) {
            return Number(record.createdById) === userId;
        }
        if (!record.createdById && record.createdBy && username) {
            return record.createdBy === username;
        }
        return false;
    }

    private buildOwnerPredicate(
        alias: string,
        ownerIdCol: string,
        ownerNameCol: string,
        userId: number,
        username?: string,
    ): { clause: string; params: Record<string, any> } {
        const params: Record<string, any> = {
            dsUserId: userId > 0 ? userId : -1,
        };
        if (username) {
            params.dsUsername = username;
            return {
                clause: `(${alias}.${ownerIdCol} = :dsUserId OR (${alias}.${ownerIdCol} IS NULL AND ${alias}.${ownerNameCol} = :dsUsername))`,
                params,
            };
        }
        return {
            clause: `${alias}.${ownerIdCol} = :dsUserId`,
            params,
        };
    }

    private async collectDeptAndDescendants(rootOrgId: number): Promise<number[]> {
        if (!this.dataSource || typeof this.dataSource.getRepository !== 'function') {
            return [rootOrgId];
        }
        try {
            const orgRepo = this.dataSource.getRepository('OrgManagement') as any;
            const allOrgs = await orgRepo.find({ select: ['organid', 'parentId'] });
            if (!Array.isArray(allOrgs) || allOrgs.length === 0) {
                return [rootOrgId];
            }

            const childrenMap = new Map<number, number[]>();
            for (const org of allOrgs) {
                if (org.parentId) {
                    const pId = Number(org.parentId);
                    const list = childrenMap.get(pId) || [];
                    list.push(Number(org.organid));
                    childrenMap.set(pId, list);
                }
            }

            const visited = new Set<number>([Number(rootOrgId)]);
            const queue: number[] = [Number(rootOrgId)];
            while (queue.length > 0) {
                const current = queue.shift()!;
                const children = childrenMap.get(current) || [];
                for (const childId of children) {
                    if (!visited.has(childId)) {
                        visited.add(childId);
                        queue.push(childId);
                    }
                }
            }
            return Array.from(visited);
        } catch (err: any) {
            this.logger.warn(`展开组织子树失败 (rootOrgId=${rootOrgId}): ${err?.message || err}`);
            return [rootOrgId];
        }
    }

    private buildSafeSelfContext(
        userId: number,
        username: string | undefined,
        organid: number | null,
        isSuperAdmin: boolean,
    ): UserDataScopeContext {
        return {
            userId,
            username,
            organid,
            isSuperAdmin,
            isAll: isSuperAdmin,
            deptIds: [],
            selfOnly: !isSuperAdmin,
            effectiveScopes: [isSuperAdmin ? '1' : '4'],
        };
    }
}
