import { SetMetadata } from '@nestjs/common';

export const AUDIT_LOG_METADATA_KEY = 'audit_log:metadata';

export type AuditBizLookup =
    | 'crudPage'
    | 'menu'
    | 'internalUser'
    | 'role'
    | 'org'
    | 'dictType'
    | 'dictData'
    | 'formDesign'
    | 'logicFlow'
    | 'approvalInstance';

export interface AuditLogMetadata {
    /** 所属业务模块名称，如 "认证中心"、"资源管理"、"低代码台账" */
    module: string;
    /** 操作动作名称，如 "用户登录"、"新增菜单资源"、"新增台账记录" */
    action: string;
    /** 可选：显式指定从 body/params/query 中提取 targetId 的字段名 */
    targetIdKey?: string;
    /** 可选：自动解析业务实体名称并拼接到 action，如 crudPage / approvalInstance */
    bizLookup?: AuditBizLookup;
}

/**
 * 标记需要写入全局操作审计日志的控制器方法
 */
export const AuditLog = (metadata: AuditLogMetadata) => SetMetadata(AUDIT_LOG_METADATA_KEY, metadata);
