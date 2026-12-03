import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';

export type ApproverRuleType = 'user' | 'dept_leader' | 'role' | 'form_field';
export type EmptyFallbackType = 'escalate' | 'fallback_user' | 'auto_skip';
export type SelfApprovalStrategy = 'escalate' | 'skip' | 'allow';
export type RoleScopeType = 'global' | 'dept' | 'dept_and_children';

export interface ApproverRuleConfig {
    isHitl: boolean;
    assigneeType: ApproverRuleType;
    assignees: number[];
    deptSource: 'applicant' | 'specific';
    targetOrgId: number | null;
    leaderLevel: number;
    selfApprovalStrategy: SelfApprovalStrategy;
    roleId: number | null;
    roleScope: RoleScopeType;
    fieldKey: string;
    fieldValueKind: 'org' | 'user';
    emptyFallback: EmptyFallbackType;
    fallbackUserId: number | null;
    approvalMode: 'or' | 'and';
}

export interface ResolvedApproverUser {
    id: number;
    name: string;
    username?: string;
}

export interface ResolvedApproversResult {
    userIds: number[];
    users: ResolvedApproverUser[];
    skipped: boolean;
    skipReason?: string;
}

function toPositiveIdList(raw: any): number[] {
    if (Array.isArray(raw)) {
        return Array.from(new Set(raw.map(v => Number(v)).filter(id => Number.isFinite(id) && id > 0)));
    }
    const single = Number(raw);
    return Number.isFinite(single) && single > 0 ? [single] : [];
}

/**
 * 统一提取人工审批节点 (rect) 与 AI 特批人 (ai-agent HITL) 的审批人配置规则
 */
export function extractApproverRuleFromNode(node: any): ApproverRuleConfig {
    const props = node?.properties || {};
    const isHitl = node?.type === 'ai-agent';

    if (isHitl) {
        const assigneeType: ApproverRuleType = ['user', 'dept_leader', 'role', 'form_field'].includes(
            props.specialAssigneeType,
        )
            ? props.specialAssigneeType
            : 'user';
        const assignees = toPositiveIdList(
            Array.isArray(props.specialApprovers) && props.specialApprovers.length > 0
                ? props.specialApprovers
                : props.specialApproverId,
        );
        const rawFallback: EmptyFallbackType = ['escalate', 'fallback_user'].includes(props.specialEmptyFallback)
            ? props.specialEmptyFallback
            : 'escalate';

        return {
            isHitl: true,
            assigneeType,
            assignees,
            deptSource: props.specialDeptSource === 'specific' ? 'specific' : 'applicant',
            targetOrgId: Number(props.specialTargetOrgId) > 0 ? Number(props.specialTargetOrgId) : null,
            leaderLevel: Math.max(1, Number(props.specialLeaderLevel) || 1),
            selfApprovalStrategy:
                props.specialSelfApprovalStrategy === 'allow'
                    ? 'allow'
                    : props.specialSelfApprovalStrategy === 'skip'
                      ? 'escalate' // HITL 节点不允许跳过自己，降级为向上追溯
                      : 'escalate',
            roleId: Number(props.specialRoleId) > 0 ? Number(props.specialRoleId) : null,
            roleScope: ['global', 'dept', 'dept_and_children'].includes(props.specialRoleScope)
                ? props.specialRoleScope
                : 'global',
            fieldKey: typeof props.specialFieldKey === 'string' ? props.specialFieldKey.trim() : '',
            fieldValueKind: props.specialFieldValueKind === 'user' ? 'user' : 'org',
            emptyFallback: rawFallback,
            fallbackUserId: Number(props.specialFallbackUserId) > 0 ? Number(props.specialFallbackUserId) : null,
            approvalMode: props.specialApprovalMode === 'and' ? 'and' : 'or',
        };
    }

    const assigneeType: ApproverRuleType = ['user', 'dept_leader', 'role', 'form_field'].includes(props.assigneeType)
        ? props.assigneeType
        : 'user';
    const assignees = toPositiveIdList(
        Array.isArray(props.assignees) && props.assignees.length > 0 ? props.assignees : props.assignee,
    );
    const defaultFallback: EmptyFallbackType = assigneeType === 'role' ? 'fallback_user' : 'escalate';
    const emptyFallback: EmptyFallbackType = ['escalate', 'fallback_user', 'auto_skip'].includes(props.emptyFallback)
        ? props.emptyFallback
        : defaultFallback;

    return {
        isHitl: false,
        assigneeType,
        assignees,
        deptSource: props.deptSource === 'specific' ? 'specific' : 'applicant',
        targetOrgId: Number(props.targetOrgId) > 0 ? Number(props.targetOrgId) : null,
        leaderLevel: Math.max(1, Number(props.leaderLevel) || 1),
        selfApprovalStrategy: ['escalate', 'skip', 'allow'].includes(props.selfApprovalStrategy)
            ? props.selfApprovalStrategy
            : 'escalate',
        roleId: Number(props.roleId) > 0 ? Number(props.roleId) : null,
        roleScope: ['global', 'dept', 'dept_and_children'].includes(props.roleScope) ? props.roleScope : 'global',
        fieldKey: typeof props.fieldKey === 'string' ? props.fieldKey.trim() : '',
        fieldValueKind: props.fieldValueKind === 'user' ? 'user' : 'org',
        emptyFallback,
        fallbackUserId: Number(props.fallbackUserId) > 0 ? Number(props.fallbackUserId) : null,
        approvalMode: props.approvalMode === 'and' ? 'and' : 'or',
    };
}

/**
 * 校验审批节点 / HITL 特批人配置完整性（保存与执行统一复用）
 */
export function validateApproverRuleForNode(node: any): string | null {
    const nodeTitle = (typeof node?.text === 'string' ? node.text : node?.text?.value) || node?.id || '审批节点';
    const rule = extractApproverRuleFromNode(node);
    const roleLabel = rule.isHitl ? `AI智能审查节点【${nodeTitle}】的人机协同特批人(HITL)` : `审批节点【${nodeTitle}】`;

    if (rule.isHitl && rule.emptyFallback === 'auto_skip') {
        return `${roleLabel}禁止设置“自动跳过”`;
    }

    if (rule.assigneeType === 'user') {
        if (rule.assignees.length === 0) {
            return rule.isHitl
                ? `AI智能审查节点【${nodeTitle}】必须配置人机协同特批人(HITL)`
                : `审批节点【${nodeTitle}】未配置审批人`;
        }
        return null;
    }

    if (rule.assigneeType === 'dept_leader' && rule.deptSource === 'specific' && !rule.targetOrgId) {
        return `${roleLabel}选择了“指定部门负责人”，请选择目标部门`;
    }
    if (rule.assigneeType === 'role' && !rule.roleId) {
        return `${roleLabel}选择了“按角色审批”，请选择目标角色`;
    }
    if (rule.assigneeType === 'form_field' && !rule.fieldKey) {
        return `${roleLabel}选择了“读取表单字段”，请选择对应的部门或人员字段`;
    }
    if (rule.emptyFallback === 'fallback_user' && !rule.fallbackUserId) {
        return `${roleLabel}的无人兜底策略选择了“转交指定兜底人”，请选择兜底审批人`;
    }

    return null;
}

@Injectable()
export class LogicFlowApproverResolver {
    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
    ) {}

    private async loadOrgMap(): Promise<Map<number, { organid: number; parentId: number | null; leaderUserId: number | null; organame: string }>> {
        const orgRepo = this.dataSource.getRepository('OrgManagement');
        const rows = await orgRepo.find({
            select: ['organid', 'parentId', 'leaderUserId', 'organame'],
        });
        const map = new Map<number, { organid: number; parentId: number | null; leaderUserId: number | null; organame: string }>();
        for (const r of rows as any[]) {
            map.set(Number(r.organid), {
                organid: Number(r.organid),
                parentId: r.parentId ? Number(r.parentId) : null,
                leaderUserId: r.leaderUserId ? Number(r.leaderUserId) : null,
                organame: r.organame || '',
            });
        }
        return map;
    }

    private collectDescendantOrgIds(
        orgMap: Map<number, { organid: number; parentId: number | null }>,
        rootOrgId: number,
    ): Set<number> {
        const childrenMap = new Map<number, number[]>();
        for (const node of orgMap.values()) {
            if (node.parentId) {
                const list = childrenMap.get(node.parentId) || [];
                list.push(node.organid);
                childrenMap.set(node.parentId, list);
            }
        }
        const visited = new Set<number>([rootOrgId]);
        const queue: number[] = [rootOrgId];
        while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const childId of childrenMap.get(cur) || []) {
                if (!visited.has(childId)) {
                    visited.add(childId);
                    queue.push(childId);
                }
            }
        }
        return visited;
    }

    private findLeaderWithEscalation(
        orgMap: Map<number, { organid: number; parentId: number | null; leaderUserId: number | null }>,
        startOrgId: number | null,
        startLevel: number,
        options: { allowEscalate: boolean; excludeUserId?: number },
    ): number | null {
        if (!startOrgId || !orgMap.has(startOrgId)) return null;

        let currentId: number | null = startOrgId;
        const visited = new Set<number>();

        // 1. 先定位到第 startLevel 级部门（1=本部门, 2=上级部门）
        for (let step = 1; step < startLevel && currentId; step++) {
            if (visited.has(currentId)) break;
            visited.add(currentId);
            const node = orgMap.get(currentId);
            currentId = node?.parentId || null;
        }

        // 2. 匹配负责人，若为空（或需要避开本人自审）且允许向上追溯，则沿 parentId 递增查找
        while (currentId && orgMap.has(currentId)) {
            if (visited.has(currentId)) break;
            visited.add(currentId);
            const node = orgMap.get(currentId)!;
            const leaderId = node.leaderUserId;
            if (leaderId && (!options.excludeUserId || leaderId !== options.excludeUserId)) {
                return leaderId;
            }
            if (!options.allowEscalate) {
                break;
            }
            currentId = node.parentId || null;
        }

        return null;
    }

    private async fetchUsersSummary(userIds: number[]): Promise<ResolvedApproverUser[]> {
        if (!userIds.length) return [];
        const userRepo = this.dataSource.getRepository('InternalUser');
        const rows = await userRepo.find({
            where: { id: In(userIds) },
            select: ['id', 'name', 'username'],
        });
        const map = new Map<number, ResolvedApproverUser>();
        for (const r of rows as any[]) {
            map.set(Number(r.id), {
                id: Number(r.id),
                name: r.name || r.username || `用户${r.id}`,
                username: r.username,
            });
        }
        // 严格过滤掉数据库里已不存在的脏 ID，保留顺序
        return userIds.map(id => map.get(id)).filter((u): u is ResolvedApproverUser => Boolean(u));
    }

    /**
     * 运行时解析节点实际审批人列表（统一服务于 rect 节点与 ai-agent HITL 特批人）
     */
    async resolveNodeApprovers(
        node: any,
        context: { applicantId: number; formData: Record<string, any> },
    ): Promise<ResolvedApproversResult> {
        const rule = extractApproverRuleFromNode(node);
        const allowAutoSkip = !rule.isHitl;
        const applicantId = Number(context.applicantId || context.formData?.applicantId || context.formData?.userId || 0);

        const userRepo = this.dataSource.getRepository('InternalUser');
        const applicant: any = applicantId
            ? await userRepo.findOne({ where: { id: applicantId }, select: ['id', 'organid', 'name'] })
            : null;
        const applicantOrgId = applicant?.organid ? Number(applicant.organid) : null;

        let candidateIds: number[] = [];
        const orgMap = await this.loadOrgMap();

        if (rule.assigneeType === 'user') {
            candidateIds = [...rule.assignees];
        } else if (rule.assigneeType === 'dept_leader') {
            const baseOrgId = rule.deptSource === 'specific' ? rule.targetOrgId : applicantOrgId;
            if (baseOrgId) {
                // 检查若为本人自审且配置了跳过
                if (allowAutoSkip && rule.selfApprovalStrategy === 'skip') {
                    const directLeader = this.findLeaderWithEscalation(orgMap, baseOrgId, rule.leaderLevel, {
                        allowEscalate: false,
                    });
                    if (directLeader && applicantId && directLeader === applicantId) {
                        return {
                            userIds: [],
                            users: [],
                            skipped: true,
                            skipReason: '发起人本人即该节点部门负责人，已按配置自动跳过',
                        };
                    }
                }

                const excludeSelf =
                    rule.selfApprovalStrategy === 'escalate' && applicantId > 0 ? applicantId : undefined;
                const leaderId = this.findLeaderWithEscalation(orgMap, baseOrgId, rule.leaderLevel, {
                    allowEscalate: rule.emptyFallback === 'escalate' || Boolean(excludeSelf),
                    excludeUserId: excludeSelf,
                });
                if (leaderId) candidateIds = [leaderId];
            }
        } else if (rule.assigneeType === 'role' && rule.roleId) {
            const qb = userRepo
                .createQueryBuilder('u')
                .innerJoin('u.roles', 'r', 'r.id = :roleId AND COALESCE(r.states, 1) <> 0', { roleId: rule.roleId })
                .select(['u.id', 'u.organid']);

            if (rule.roleScope === 'dept') {
                if (applicantOrgId) {
                    qb.andWhere('u.organid = :applicantOrgId', { applicantOrgId });
                } else {
                    qb.andWhere('1 = 0');
                }
            } else if (rule.roleScope === 'dept_and_children') {
                if (applicantOrgId) {
                    const scopeIds = Array.from(this.collectDescendantOrgIds(orgMap, applicantOrgId));
                    qb.andWhere('u.organid IN (:...scopeIds)', { scopeIds });
                } else {
                    qb.andWhere('1 = 0');
                }
            }

            const matchedUsers: any[] = await qb.getMany();
            candidateIds = Array.from(
                new Set(matchedUsers.map(u => Number(u.id)).filter(id => Number.isFinite(id) && id > 0)),
            );

            // 若角色范围命中仅有发起人本人，依据自审策略处理
            if (candidateIds.length === 1 && applicantId && candidateIds[0] === applicantId) {
                if (allowAutoSkip && rule.selfApprovalStrategy === 'skip') {
                    return {
                        userIds: [],
                        users: [],
                        skipped: true,
                        skipReason: '当前角色节点仅命中发起人本人，已按配置自动跳过',
                    };
                }
                if (rule.selfApprovalStrategy === 'escalate' && applicantOrgId) {
                    const escalated = this.findLeaderWithEscalation(orgMap, applicantOrgId, 1, {
                        allowEscalate: true,
                        excludeUserId: applicantId,
                    });
                    candidateIds = escalated ? [escalated] : [];
                }
            }
        } else if (rule.assigneeType === 'form_field' && rule.fieldKey) {
            const rawVal = context.formData?.[rule.fieldKey];
            if (rule.fieldValueKind === 'user') {
                candidateIds = toPositiveIdList(rawVal);
            } else {
                const orgVal = Array.isArray(rawVal) ? rawVal[rawVal.length - 1] : rawVal;
                const parsedOrgId = Number(orgVal);
                if (Number.isFinite(parsedOrgId) && parsedOrgId > 0) {
                    const leaderId = this.findLeaderWithEscalation(orgMap, parsedOrgId, 1, {
                        allowEscalate: rule.emptyFallback === 'escalate',
                        excludeUserId:
                            rule.selfApprovalStrategy === 'escalate' && applicantId > 0 ? applicantId : undefined,
                    });
                    if (leaderId) candidateIds = [leaderId];
                }
            }
        }

        // 校验候选人真实存在性
        let users = await this.fetchUsersSummary(candidateIds);
        let userIds = users.map(u => u.id);

        // 统一无人兜底逻辑
        if (userIds.length === 0 && rule.emptyFallback === 'escalate' && applicantOrgId) {
            const escalatedId = this.findLeaderWithEscalation(orgMap, applicantOrgId, 1, {
                allowEscalate: true,
                excludeUserId: rule.selfApprovalStrategy === 'escalate' && applicantId > 0 ? applicantId : undefined,
            });
            if (escalatedId) {
                users = await this.fetchUsersSummary([escalatedId]);
                userIds = users.map(u => u.id);
            }
        }

        if (userIds.length === 0 && rule.fallbackUserId) {
            users = await this.fetchUsersSummary([rule.fallbackUserId]);
            userIds = users.map(u => u.id);
        }

        if (userIds.length === 0 && allowAutoSkip && rule.emptyFallback === 'auto_skip') {
            return {
                userIds: [],
                users: [],
                skipped: true,
                skipReason: '未匹配到有效审批人，节点已按兜底策略自动跳过',
            };
        }

        return {
            userIds,
            users,
            skipped: false,
        };
    }
}
