import { Logger } from '@nestjs/common';
import { AGENT_ROLES, normalizeAgentRole } from '../agent-flow/core/agent-roles.constant';
import { useAgentLlm } from '../agent-flow/core/use-agent-llm';
import { extractApproverRuleFromNode } from './logic-flow-approver.resolver';

const logger = new Logger('LogicFlowAi');

export interface WorkflowFormFieldContext {
    id: string;
    label: string;
    type?: string;
    isOrgField?: boolean;
    isUserField?: boolean;
}

export interface WorkflowAiContext {
    formId?: number | null;
    formName?: string;
    formFields: WorkflowFormFieldContext[];
    users: Array<{ id: number; name: string; username?: string }>;
    roles: Array<{ id: number; name: string }>;
    orgs: Array<{ organid: number; organame: string; hasLeader: boolean }>;
}

export interface GeneratedWorkflowPayload {
    name: string;
    description: string;
    edgeType: 'bezier' | 'polyline' | 'line';
    graphData: {
        edgeType: 'bezier' | 'polyline' | 'line';
        nodes: any[];
        edges: any[];
    };
    orderedNodes: any[];
    orderedEdges: any[];
}

export const REGISTERED_AI_AGENTS = [
    { role: AGENT_ROLES.FINANCE_INVOICE, name: '财务-发票验真与查重初审专员', domain: '财务报销/发票查重' },
    { role: AGENT_ROLES.FINANCE_BUDGET, name: '财务-部门预算与额度管控专员', domain: '财务预算超支核验' },
    { role: AGENT_ROLES.FINANCE_ANTI_FRAUD, name: '财务-内控防舞弊与关联交易专员', domain: '财务防舞弊审计' },
    { role: AGENT_ROLES.FINANCE_JOINT_REVIEW, name: '财务-合议风控并行审查专员', domain: '并行调度发票+预算联合审查' },
    { role: AGENT_ROLES.LEGAL_CONTRACT, name: '法务-商务合同合规审查专员', domain: '合同条款/法务风控' },
    { role: AGENT_ROLES.LEGAL_LABOR, name: '法务-劳动用工合规审查专员', domain: '劳动人事合同审查' },
    { role: AGENT_ROLES.HR_LEAVE, name: '人事-考勤假勤与工时冲突核验员', domain: '请假/考勤冲突审查' },
];

const AGENT_NAME_MAP = new Map(REGISTERED_AI_AGENTS.map(a => [a.role as string, a.name]));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export { sleep as delayForStream };

function buildSystemPrompt(ctx: WorkflowAiContext): string {
    const formFieldsDesc =
        ctx.formFields.length > 0
            ? JSON.stringify(ctx.formFields.slice(0, 40))
            : '（未指定关联表单，条件表达式可使用 totalAmount、days、department 等通用字段；AI 节点 amountField 默认用 "totalAmount"）';

    const rolesDesc =
        ctx.roles.length > 0
            ? JSON.stringify(ctx.roles.slice(0, 30))
            : '（暂无角色数据）';

    const orgsDesc =
        ctx.orgs.length > 0
            ? JSON.stringify(ctx.orgs.slice(0, 30))
            : '（暂无组织数据）';

    const usersDesc =
        ctx.users.length > 0
            ? JSON.stringify(ctx.users.slice(0, 40))
            : '（暂无成员数据）';

    const agentsDesc = JSON.stringify(REGISTERED_AI_AGENTS);

    return `你是一位精通企业级审批流引擎（LogicFlow + BPMN + LangGraph AI Agent）的架构师。
你的任务是根据用户描述生成完整可执行的审批流程图 JSON（无需手算像素坐标，后端会自动进行 DAG 分层拓扑排版）。

【严格输出要求】
1. 必须仅输出一个合法 JSON 对象，禁止输出 Markdown 解释或多余文字。
2. 为了支持流式边生成边绘制，请严格按顺序输出字段："name" -> "description" -> "nodes"（按从开始到结束流转顺序排列）-> "edges"：
{
  "name": "流程模板中文名称",
  "description": "一句话流程业务说明",
  "nodes": [
    {
      "id": "唯一英文或数字编号，如 start_1 / ai_1 / gw_1 / rect_1 / end_1",
      "type": "start-node | rect | diamond | ai-agent | end-node",
      "label": "节点展示名称",
      "properties": { ... }
    }
  ],
  "edges": [
    {
      "id": "edge_1",
      "sourceNodeId": "源节点id",
      "targetNodeId": "目标节点id",
      "label": "连线文本（条件分支务必写明如 >5000、<=5000、默认）",
      "condition": "仅从 diamond 出发且非默认分支时填写 JS 表达式，如 totalAmount > 5000",
      "isDefault": false
    }
  ]
}

【核心引擎约束（必须 100% 遵守，否则无法保存执行）】
1. 必须有且仅有一个 type="start-node"（label 建议 "开始"）和至少一个 type="end-node"（label 建议 "结束"）。
2. 所有非 end-node 节点必须至少有一条出边；所有节点必须从 start-node 可达并最终连向 end-node。
3. 【单出边铁律 — 严禁普通节点直接分叉】start-node、rect、ai-agent 节点最多只能连接 1 条出边！凡是存在任何按条件（如金额大小、请假天数、审批分支、是否合规）走不同路径的场景，**必须**先连向一个 type="diamond" 菱形条件网关节点，再由该 diamond 网关分出 ≥2 条分支边！绝对不允许 start-node 或 rect 直接拉出两条线！
4. 条件网关 type="diamond"：
   - 必须至少连接 2 条出边；
   - 其中必须有且仅有 1 条作为默认兜底分支（"isDefault": true, "condition": "", "label": "默认/其他"），其余分支必须给出合法布尔表达式 condition（例如 totalAmount > 5000）；
   - 【字段名铁律】当已绑定关联表单字段时，condition 表达式里的变量名、ai-agent.amountField 以及 form_field.fieldKey **必须严格使用下方表单字段中的真实 id**（也可使用引擎内置变量 complianceScore、ai_pass），严禁自造不存在的英文字段名！
4. 人工审批节点 type="rect" 的 properties 支持四种选人策略：
   - 指定成员（"assigneeType": "user"）：必须从系统真实成员列表选取 "assignees": [数字userId...], "approvalMode": "or" | "and"；
   - 部门负责人（"assigneeType": "dept_leader"）："deptSource": "applicant" | "specific"（若为 specific 必须给真实 "targetOrgId"），"leaderLevel": 1,"selfApprovalStrategy": "escalate" | "skip" | "allow", "emptyFallback": "escalate" | "fallback_user" | "auto_skip"（若为 fallback_user 必须给真实 "fallbackUserId"）；
   - 按角色审批（"assigneeType": "role"）：必须从系统真实角色列表选取 "roleId": 数字roleId, "roleScope": "global" | "dept" | "dept_and_children", "emptyFallback": "fallback_user" | "auto_skip" | "escalate"（推荐如果找不到确切角色名时，改用 dept_leader）；
   - 读取表单字段（"assigneeType": "form_field"）："fieldKey": "真实表单字段id", "fieldValueKind": "org" | "user", "emptyFallback": "escalate" | "fallback_user" | "auto_skip"。
5. AI 智能审查节点 type="ai-agent" 的 properties：
   - "agentRole": 必须从可用智能体清单中选择其一；
   - "amountField": 必填！优先取当前表单中的金额/数值字段 id，无关联表单时填 "totalAmount"；
   - "riskThreshold": 1~100 整数（默认 80）；
   - 必须配置 HITL 人机协同特批人（使用 special* 前缀属性，支持与 rect 相同的四种方式，例如 "specialAssigneeType": "dept_leader", "specialDeptSource": "applicant", "specialLeaderLevel": 1, "specialEmptyFallback": "escalate"；或者指定 "specialAssigneeType": "user", "specialApprovers": [真实userId]；或者 "specialAssigneeType": "role", "specialRoleId": 真实roleId）；
   - 【铁律】AI 节点 HITL 特批人禁止设置 "specialEmptyFallback": "auto_skip"，只能用 "escalate" 或 "fallback_user"（配真实 specialFallbackUserId）；
   - 【防冗余分支铁律】ai-agent 节点本身已经内置了“不合规挂起 -> 特批人放行继续 / 驳回结束”的人机协同闭环！因此当需求说“AI 初审（不合规由 XX 特批放行），通过后再由 YY 审批”时，只需在 ai-agent 属性上配好 special* 特批规则，并直接拉出 1 条唯一出边连向后续 YY 审批节点即可；**严禁在 ai-agent 后面额外画一个“AI初审结果判断”条件网关或单独的“特批”矩形节点**（除非用户明确要求对具体评分区间走不同业务路径）！

【当前真实业务上下文（严禁编造不存在的 ID 或字段）】
- 可用 AI 智能体：
${agentsDesc}
- 当前关联表单字段（${ctx.formName || '未绑定表单'}）：
${formFieldsDesc}
- 系统真实角色：
${rolesDesc}
- 系统真实组织部门：
${orgsDesc}
- 系统真实成员：
${usersDesc}`;
}

/**
 * 确定性 DAG 分层拓扑排版（自动计算节点坐标、尺寸与起止锚点，零重叠）
 */
export function layoutWorkflowGraph(
    graphData: { nodes?: any[]; edges?: any[]; edgeType?: string },
    edgeType: 'bezier' | 'polyline' | 'line' = 'bezier',
): {
    graphData: { edgeType: 'bezier' | 'polyline' | 'line'; nodes: any[]; edges: any[] };
    orderedNodes: any[];
    orderedEdges: any[];
} {
    const rawNodes = Array.isArray(graphData?.nodes) ? graphData.nodes : [];
    const rawEdges = Array.isArray(graphData?.edges) ? graphData.edges : [];
    if (rawNodes.length === 0) {
        return {
            graphData: { edgeType, nodes: [], edges: [] },
            orderedNodes: [],
            orderedEdges: [],
        };
    }

    const nodeMap = new Map<string, any>();
    for (const n of rawNodes) {
        if (n?.id) nodeMap.set(String(n.id), n);
    }

    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    for (const id of nodeMap.keys()) {
        outgoing.set(id, []);
        incoming.set(id, []);
    }
    for (const e of rawEdges) {
        const s = String(e?.sourceNodeId || '');
        const t = String(e?.targetNodeId || '');
        if (nodeMap.has(s) && nodeMap.has(t) && s !== t) {
            outgoing.get(s)!.push(t);
            incoming.get(t)!.push(s);
        }
    }

    // 1. 计算每个节点的拓扑最长深度 rank（防环兜底）
    const rankMap = new Map<string, number>();
    const roots = Array.from(nodeMap.values()).filter(n => n.type === 'start-node' || (incoming.get(n.id)?.length || 0) === 0);
    const queue: string[] = roots.map(r => r.id);
    for (const id of queue) {
        rankMap.set(id, nodeMap.get(id)?.type === 'start-node' ? 0 : 0);
    }

    const maxVisits = nodeMap.size * Math.max(2, rawEdges.length + 1);
    let visits = 0;
    while (queue.length > 0 && visits < maxVisits) {
        visits++;
        const curId = queue.shift()!;
        const curRank = rankMap.get(curId) ?? 0;
        for (const nextId of outgoing.get(curId) || []) {
            const candidate = curRank + 1;
            const prev = rankMap.get(nextId);
            if (prev === undefined || (candidate > prev && candidate <= nodeMap.size + 1)) {
                rankMap.set(nextId, candidate);
                queue.push(nextId);
            }
        }
    }

    // 孤立节点兜底层级，end-node 统一定位到最末层
    let maxNonEndRank = 0;
    for (const [id, n] of nodeMap.entries()) {
        if (!rankMap.has(id)) {
            rankMap.set(id, n.type === 'start-node' ? 0 : 1);
        }
        if (n.type !== 'end-node') {
            maxNonEndRank = Math.max(maxNonEndRank, rankMap.get(id) ?? 0);
        }
    }
    for (const [id, n] of nodeMap.entries()) {
        if (n.type === 'end-node') {
            rankMap.set(id, Math.max(rankMap.get(id) ?? 1, maxNonEndRank + 1));
        }
    }

    // 2. 分组并在每层内部利用父节点平均 Y 坐标减少连线交叉
    const layers = new Map<number, any[]>();
    for (const n of nodeMap.values()) {
        const r = rankMap.get(n.id) ?? 0;
        const arr = layers.get(r) || [];
        arr.push(n);
        layers.set(r, arr);
    }

    const sortedRanks = Array.from(layers.keys()).sort((a, b) => a - b);
    const startX = 160;
    const xGap = 255;
    const centerY = 300;
    const yGap = 195;

    const posMap = new Map<string, { x: number; y: number; halfW: number; halfH: number }>();

    const getNodeSize = (type: string) => {
        if (type === 'start-node' || type === 'end-node') return { halfW: 20, halfH: 20 };
        if (type === 'diamond') return { halfW: 50, halfH: 32 };
        if (type === 'ai-agent') return { halfW: 95, halfH: 34 };
        return { halfW: 65, halfH: 30 };
    };

    for (const r of sortedRanks) {
        const layerNodes = layers.get(r) || [];
        layerNodes.sort((a, b) => {
            const parentsA = (incoming.get(a.id) || []).map(pid => posMap.get(pid)?.y).filter((y): y is number => y !== undefined);
            const parentsB = (incoming.get(b.id) || []).map(pid => posMap.get(pid)?.y).filter((y): y is number => y !== undefined);
            const avgA = parentsA.length > 0 ? parentsA.reduce((s, y) => s + y, 0) / parentsA.length : a.y ?? centerY;
            const avgB = parentsB.length > 0 ? parentsB.reduce((s, y) => s + y, 0) / parentsB.length : b.y ?? centerY;
            if (avgA !== avgB) return avgA - avgB;
            return String(a.id).localeCompare(String(b.id));
        });

        const count = layerNodes.length;
        const totalHeight = (count - 1) * yGap;
        const x = startX + r * xGap;

        layerNodes.forEach((n, idx) => {
            const y = Math.round(centerY - totalHeight / 2 + idx * yGap);
            const sz = getNodeSize(n.type);
            posMap.set(n.id, { x, y, ...sz });
        });
    }

    // 3. 构造标准 LogicFlow 节点对象（兼容自定义图形尺寸与文本位置）
    const laidOutNodes: any[] = [];
    for (const r of sortedRanks) {
        for (const n of layers.get(r) || []) {
            const pos = posMap.get(n.id)!;
            const label =
                (typeof n.text === 'string' ? n.text : n.text?.value) ||
                n.label ||
                (n.type === 'start-node' ? '开始' : n.type === 'end-node' ? '结束' : '审批节点');

            const properties = { ...(n.properties || {}) };
            if (n.type === 'ai-agent') {
                properties.width = properties.width || 190;
                properties.height = properties.height || 68;
            } else if (n.type === 'rect') {
                properties.width = properties.width || 130;
                properties.height = properties.height || 60;
            } else if (n.type === 'diamond') {
                properties.rx = properties.rx || 48;
                properties.ry = properties.ry || 32;
            }

            laidOutNodes.push({
                id: String(n.id),
                type: n.type,
                x: pos.x,
                y: pos.y,
                properties,
                text: {
                    x: pos.x,
                    y: pos.y,
                    value: String(label),
                },
            });
        }
    }

    // 4. 构造标准 LogicFlow 连线对象
    const laidOutEdges: any[] = [];
    const sortedEdges = [...rawEdges].sort((a, b) => {
        const ra = rankMap.get(String(a.sourceNodeId)) ?? 0;
        const rb = rankMap.get(String(b.sourceNodeId)) ?? 0;
        if (ra !== rb) return ra - rb;
        const ya = posMap.get(String(a.targetNodeId))?.y ?? 0;
        const yb = posMap.get(String(b.targetNodeId))?.y ?? 0;
        return ya - yb;
    });

    for (let idx = 0; idx < sortedEdges.length; idx++) {
        const e = sortedEdges[idx];
        const sPos = posMap.get(String(e.sourceNodeId));
        const tPos = posMap.get(String(e.targetNodeId));
        if (!sPos || !tPos) continue;

        const sameOrBackward = sPos.x >= tPos.x;
        const startPoint = sameOrBackward
            ? { x: sPos.x, y: sPos.y + sPos.halfH }
            : { x: sPos.x + sPos.halfW, y: sPos.y };
        const endPoint = sameOrBackward
            ? { x: tPos.x, y: tPos.y + tPos.halfH }
            : { x: tPos.x - tPos.halfW, y: tPos.y };

        const label = (typeof e.text === 'string' ? e.text : e.text?.value) || e.label || '';
        const edgeProps = { ...(e.properties || {}) };
        if (e.condition !== undefined && edgeProps.condition === undefined) {
            edgeProps.condition = e.condition;
        }
        if (e.isDefault !== undefined && edgeProps.isDefault === undefined) {
            edgeProps.isDefault = Boolean(e.isDefault);
        }
        edgeProps.branchType = edgeProps.isDefault ? 'default' : edgeProps.condition ? 'condition' : edgeProps.branchType || '';

        const edgeObj: any = {
            id: String(e.id || `edge_${idx + 1}`),
            type: edgeType,
            sourceNodeId: String(e.sourceNodeId),
            targetNodeId: String(e.targetNodeId),
            startPoint,
            endPoint,
            properties: edgeProps,
        };
        if (label) {
            const dy = sPos.y !== tPos.y ? (tPos.y > sPos.y ? 14 : -14) : -12;
            edgeObj.text = {
                x: Math.round((startPoint.x + endPoint.x) / 2),
                y: Math.round((startPoint.y + endPoint.y) / 2) + dy,
                value: String(label),
            };
        }
        laidOutEdges.push(edgeObj);
    }

    return {
        graphData: {
            edgeType,
            nodes: laidOutNodes,
            edges: laidOutEdges,
        },
        orderedNodes: laidOutNodes,
        orderedEdges: laidOutEdges,
    };
}

function matchByIdOrName<T extends Record<string, any>>(
    rawId: any,
    rawName: string | undefined,
    list: T[],
    idKey: keyof T,
    nameKey: keyof T,
): T | null {
    const numId = Number(rawId);
    if (Number.isFinite(numId) && numId > 0) {
        const hit = list.find(item => Number(item[idKey]) === numId);
        if (hit) return hit;
    }
    if (rawName && typeof rawName === 'string') {
        const kw = rawName.trim().toLowerCase();
        if (kw) {
            const exact = list.find(item => String(item[nameKey] || '').toLowerCase() === kw);
            if (exact) return exact;
            const fuzzy = list.find(item => String(item[nameKey] || '').toLowerCase().includes(kw) || kw.includes(String(item[nameKey] || '').toLowerCase()));
            if (fuzzy) return fuzzy;
        }
    }
    return null;
}

function normalizeApproverProperties(
    node: any,
    isHitl: boolean,
    ctx: WorkflowAiContext,
): Record<string, any> {
    const props = { ...(node?.properties || {}) };
    const rule = extractApproverRuleFromNode({ type: isHitl ? 'ai-agent' : 'rect', properties: props });

    // 自动匹配真实角色/部门/成员，降低大模型轻微 ID 误差
    let assigneeLabel = '';
    if (rule.assigneeType === 'role') {
        const matchedRole = matchByIdOrName(rule.roleId, props.roleName || props.specialRoleName || node?.label, ctx.roles, 'id', 'name');
        if (matchedRole) {
            rule.roleId = Number(matchedRole.id);
            const scopeText = rule.roleScope === 'dept' ? '本部门' : rule.roleScope === 'dept_and_children' ? '本部门及下级' : '全公司';
            assigneeLabel = `角色: ${matchedRole.name}(${scopeText})`;
        } else {
            // 系统中若暂无对应角色名，优雅降级为部门负责人
            rule.assigneeType = 'dept_leader';
            rule.deptSource = 'applicant';
            rule.emptyFallback = 'escalate';
        }
    }

    if (rule.assigneeType === 'user') {
        const validUsers = rule.assignees
            .map(uid => ctx.users.find(u => Number(u.id) === Number(uid)))
            .filter((u): u is NonNullable<typeof u> => Boolean(u));
        if (validUsers.length > 0) {
            rule.assignees = validUsers.map(u => Number(u.id));
            assigneeLabel = validUsers.map(u => u.name).join('、');
        } else if (ctx.users.length > 0) {
            rule.assigneeType = 'dept_leader';
            rule.deptSource = 'applicant';
            rule.emptyFallback = 'escalate';
        }
    }

    if (rule.assigneeType === 'dept_leader') {
        if (rule.deptSource === 'specific') {
            const matchedOrg = matchByIdOrName(rule.targetOrgId, props.targetOrgName || props.specialTargetOrgName, ctx.orgs, 'organid', 'organame');
            if (matchedOrg) {
                rule.targetOrgId = Number(matchedOrg.organid);
                assigneeLabel = `${matchedOrg.organame}负责人(第${rule.leaderLevel}级)`;
            } else {
                rule.deptSource = 'applicant';
                rule.targetOrgId = null;
            }
        }
        if (!assigneeLabel) {
            assigneeLabel = `发起人部门负责人(第${rule.leaderLevel}级)`;
        }
    }

    if (rule.assigneeType === 'form_field') {
        const matchedField =
            ctx.formFields.find(f => f.id === rule.fieldKey) ||
            ctx.formFields.find(f => f.isOrgField || f.isUserField);
        if (matchedField) {
            rule.fieldKey = matchedField.id;
            rule.fieldValueKind = matchedField.isUserField && !matchedField.isOrgField ? 'user' : rule.fieldValueKind;
            assigneeLabel = `表单字段: ${matchedField.label}`;
        } else {
            rule.assigneeType = 'dept_leader';
            rule.deptSource = 'applicant';
            assigneeLabel = '发起人部门负责人(第1级)';
        }
    }

    if (isHitl && rule.emptyFallback === 'auto_skip') {
        rule.emptyFallback = 'escalate';
    }
    if (rule.emptyFallback === 'fallback_user') {
        const validFallback = ctx.users.find(u => Number(u.id) === Number(rule.fallbackUserId)) || ctx.users[0];
        if (validFallback) {
            rule.fallbackUserId = Number(validFallback.id);
        } else {
            rule.emptyFallback = 'escalate';
            rule.fallbackUserId = null;
        }
    }

    if (isHitl) {
        return {
            ...props,
            specialAssigneeType: rule.assigneeType,
            specialApprovers: rule.assigneeType === 'user' ? rule.assignees : [],
            specialApproverId: rule.assigneeType === 'user' ? rule.assignees[0] || '' : '',
            specialAssigneeLabel: assigneeLabel,
            specialDeptSource: rule.deptSource,
            specialTargetOrgId: rule.targetOrgId,
            specialLeaderLevel: rule.leaderLevel,
            specialSelfApprovalStrategy: rule.selfApprovalStrategy === 'allow' ? 'allow' : 'escalate',
            specialRoleId: rule.roleId,
            specialRoleScope: rule.roleScope,
            specialFieldKey: rule.fieldKey,
            specialFieldValueKind: rule.fieldValueKind,
            specialEmptyFallback: rule.emptyFallback === 'fallback_user' ? 'fallback_user' : 'escalate',
            specialFallbackUserId: rule.fallbackUserId,
            specialApprovalMode: rule.approvalMode,
        };
    }

    return {
        ...props,
        assigneeType: rule.assigneeType,
        assignees: rule.assigneeType === 'user' ? rule.assignees : [],
        assignee: rule.assigneeType === 'user' ? rule.assignees[0] || '' : '',
        assigneeName: rule.assigneeType === 'user' ? assigneeLabel : '',
        assigneeLabel,
        deptSource: rule.deptSource,
        targetOrgId: rule.targetOrgId,
        leaderLevel: rule.leaderLevel,
        selfApprovalStrategy: rule.selfApprovalStrategy,
        roleId: rule.roleId,
        roleScope: rule.roleScope,
        fieldKey: rule.fieldKey,
        fieldValueKind: rule.fieldValueKind,
        emptyFallback: rule.emptyFallback,
        fallbackUserId: rule.fallbackUserId,
        approvalMode: rule.approvalMode,
    };
}

function normalizeAndValidateAiWorkflow(
    parsed: any,
    ctx: WorkflowAiContext,
    edgeType: 'bezier' | 'polyline' | 'line',
    validateWorkflowFn: (graphData: any) => string[],
): { valid: boolean; errors: string[]; payload?: GeneratedWorkflowPayload } {
    if (!parsed || typeof parsed !== 'object') {
        return { valid: false, errors: ['AI 输出不是合法的 JSON 对象'] };
    }
    const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
    if (rawNodes.length < 2) {
        return { valid: false, errors: ['流程图至少需要包含开始节点和结束节点'] };
    }

    const errors: string[] = [];
    const allowedTypes = new Set(['start-node', 'rect', 'diamond', 'ai-agent', 'end-node']);
    const defaultAmountField =
        ctx.formFields.find(f => /amount|money|price|fee|je|je$|cost|total/i.test(f.id) || f.type === 'number')?.id ||
        'totalAmount';

    const normalizedNodes = rawNodes.map((n: any, idx: number) => {
        const type = allowedTypes.has(n?.type) ? n.type : 'rect';
        const id = String(n?.id || `${type.replace('-', '_')}_${idx + 1}`).trim();
        const label =
            (typeof n?.label === 'string' && n.label.trim()) ||
            (typeof n?.text === 'string' && n.text.trim()) ||
            n?.text?.value ||
            (type === 'start-node' ? '开始' : type === 'end-node' ? '结束' : type === 'diamond' ? '条件判断' : type === 'ai-agent' ? 'AI智能初审' : '人工审批');

        let properties = { ...(n?.properties || {}) };
        if (type === 'rect') {
            properties = normalizeApproverProperties({ ...n, label, properties }, false, ctx);
        } else if (type === 'ai-agent') {
            const role = normalizeAgentRole(properties.agentRole);
            const validRole = AGENT_NAME_MAP.has(role) ? role : AGENT_ROLES.FINANCE_INVOICE;
            properties.agentRole = validRole;
            properties.agentRoleName = AGENT_NAME_MAP.get(validRole) || '财务-发票验真与查重初审专员';
            properties.riskThreshold = Math.min(100, Math.max(1, Number(properties.riskThreshold) || 80));
            const matchedAmountField =
                ctx.formFields.find(f => f.id === properties.amountField)?.id ||
                (typeof properties.amountField === 'string' && properties.amountField.trim() ? properties.amountField.trim() : defaultAmountField);
            properties.amountField = matchedAmountField;
            properties = normalizeApproverProperties({ ...n, label, properties }, true, ctx);
        } else if (type === 'start-node' || type === 'end-node') {
            properties = {};
        }

        return { id, type, label, properties };
    });

    const nodeTypeMap = new Map(normalizedNodes.map(n => [n.id, n.type]));
    const startCount = normalizedNodes.filter(n => n.type === 'start-node').length;
    const endCount = normalizedNodes.filter(n => n.type === 'end-node').length;
    if (startCount !== 1) errors.push(`流程图必须有且仅有 1 个 start-node（当前 ${startCount} 个）`);
    if (endCount < 1) errors.push('流程图至少需要 1 个 end-node');

    const normalizedEdges = rawEdges.map((e: any, idx: number) => ({
        id: String(e?.id || `edge_${idx + 1}`),
        sourceNodeId: String(e?.sourceNodeId || ''),
        targetNodeId: String(e?.targetNodeId || ''),
        label: typeof e?.label === 'string' ? e.label : typeof e?.text === 'string' ? e.text : e?.text?.value || '',
        condition: typeof e?.condition === 'string' ? e.condition : typeof e?.properties?.condition === 'string' ? e.properties.condition : '',
        isDefault: Boolean(e?.isDefault ?? e?.properties?.isDefault),
    }));

    // 校准每个 diamond 的分支兜底：确保若无任何默认分支，将最后一条无条件边自动标记为默认分支
    for (const dNode of normalizedNodes.filter(n => n.type === 'diamond')) {
        const outs = normalizedEdges.filter(e => e.sourceNodeId === dNode.id);
        if (outs.length >= 2 && !outs.some(e => e.isDefault)) {
            const fallbackEdge = outs.find(e => !e.condition?.trim()) || outs[outs.length - 1];
            fallbackEdge.isDefault = true;
            fallbackEdge.condition = '';
            if (!fallbackEdge.label) fallbackEdge.label = '默认';
        }
    }

    // 确定性收尾兜底：若存在已接入主链路的业务节点 (rect / ai-agent) 遗漏了连向 end-node 的出边，自动补齐到结束节点
    const endNode = normalizedNodes.find(n => n.type === 'end-node');
    const startNodeForHeal = normalizedNodes.find(n => n.type === 'start-node');
    if (endNode && startNodeForHeal) {
        const adjHeal = new Map<string, string[]>();
        const outCountHeal = new Map<string, number>();
        for (const e of normalizedEdges) {
            const list = adjHeal.get(e.sourceNodeId) || [];
            list.push(e.targetNodeId);
            adjHeal.set(e.sourceNodeId, list);
            outCountHeal.set(e.sourceNodeId, (outCountHeal.get(e.sourceNodeId) || 0) + 1);
        }
        const visitedHeal = new Set<string>([startNodeForHeal.id]);
        const qHeal = [startNodeForHeal.id];
        while (qHeal.length > 0) {
            const cur = qHeal.shift()!;
            for (const nxt of adjHeal.get(cur) || []) {
                if (!visitedHeal.has(nxt)) {
                    visitedHeal.add(nxt);
                    qHeal.push(nxt);
                }
            }
        }
        for (const n of normalizedNodes) {
            if (
                (n.type === 'rect' || n.type === 'ai-agent') &&
                visitedHeal.has(n.id) &&
                (outCountHeal.get(n.id) || 0) === 0
            ) {
                normalizedEdges.push({
                    id: `edge_auto_end_${normalizedEdges.length + 1}`,
                    sourceNodeId: n.id,
                    targetNodeId: endNode.id,
                    label: '',
                    condition: '',
                    isDefault: false,
                });
            }
        }
    }

    const laidOut = layoutWorkflowGraph({ nodes: normalizedNodes, edges: normalizedEdges }, edgeType);

    // 复用主流程校验器做强校验（含非网关节点单出边、diamond 分支与人员配置强校验）
    errors.push(...validateWorkflowFn(laidOut.graphData));

    // 若已绑定表单字段清单，强校验条件表达式与节点字段引用必须真实存在于当前表单中
    if (ctx.formFields.length > 0) {
        const validFieldSet = new Set(ctx.formFields.map(f => f.id));
        const builtinVars = new Set([
            'complianceScore',
            'ai_pass',
            'applicantId',
            'userId',
            'true',
            'false',
            'null',
            'undefined',
            'NaN',
            'Math',
            'Number',
            'String',
            'Boolean',
            'Array',
            'includes',
            'length',
        ]);
        const fieldSummary = ctx.formFields.map(f => `${f.label}(${f.id})`).join('、');

        for (const node of laidOut.graphData.nodes) {
            if (node.type === 'ai-agent') {
                const af = String(node.properties?.amountField || '').trim();
                if (af && !validFieldSet.has(af)) {
                    errors.push(`AI节点【${node.text?.value || node.id}】的 amountField="${af}" 不在关联表单字段中，请从以下真实字段选择: ${fieldSummary}`);
                }
            }
        }

        for (const edge of laidOut.graphData.edges) {
            const cond = String(edge.properties?.condition || '').trim();
            if (!cond || edge.properties?.isDefault) continue;
            // 剥离字符串字面量后提取标识符，校验引用的字段 key 是否真实存在
            const stripped = cond.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, ' ');
            const tokens = stripped.match(/\b[a-zA-Z_$][a-zA-Z0-9_$]*\b/g) || [];
            for (const tok of tokens) {
                if (builtinVars.has(tok) || /_(score|pass)$/.test(tok)) continue;
                if (!validFieldSet.has(tok)) {
                    errors.push(`条件分支表达式 "${cond}" 引用了当前表单不存在的字段 "${tok}"，可用真实字段为: ${fieldSummary}`);
                    break;
                }
            }
        }
    }

    // 额外校验：从 start-node 出发所有节点可达性检查
    const startNode = laidOut.graphData.nodes.find(n => n.type === 'start-node');
    if (startNode) {
        const adj = new Map<string, string[]>();
        for (const e of laidOut.graphData.edges) {
            const list = adj.get(e.sourceNodeId) || [];
            list.push(e.targetNodeId);
            adj.set(e.sourceNodeId, list);
        }
        const visited = new Set<string>([startNode.id]);
        const q = [startNode.id];
        while (q.length > 0) {
            const cur = q.shift()!;
            for (const nxt of adj.get(cur) || []) {
                if (!visited.has(nxt)) {
                    visited.add(nxt);
                    q.push(nxt);
                }
            }
        }
        const unreachable = laidOut.graphData.nodes.filter(n => !visited.has(n.id));
        if (unreachable.length > 0) {
            errors.push(`存在从开始节点不可达的孤立节点: ${unreachable.map(u => u.text?.value || u.id).join('、')}`);
        }
        const reachableEnd = laidOut.graphData.nodes.some(n => visited.has(n.id) && nodeTypeMap.get(n.id) === 'end-node');
        if (!reachableEnd) {
            errors.push('从开始节点出发无法到达结束节点');
        }
    }

    if (errors.length > 0) {
        return { valid: false, errors: Array.from(new Set(errors)) };
    }

    return {
        valid: true,
        errors: [],
        payload: {
            name: (typeof parsed.name === 'string' && parsed.name.trim()) || 'AI 智能生成审批流',
            description: (typeof parsed.description === 'string' && parsed.description.trim()) || '',
            edgeType,
            graphData: laidOut.graphData,
            orderedNodes: laidOut.orderedNodes,
            orderedEdges: laidOut.orderedEdges,
        },
    };
}

/**
 * 增量 JSON 扫描器：在 LLM 逐字流式输出 JSON 的同时，实时提取已闭合的 name / node / edge 对象
 */
export class StreamingWorkflowJsonScanner {
    private scannedNodesCount = 0;
    private scannedEdgesCount = 0;
    private nameEmitted = false;
    private streamedNodePositions = new Map<string, { x: number; y: number; halfW: number; halfH: number }>();

    constructor(
        private readonly ctx: WorkflowAiContext,
        private readonly edgeType: 'bezier' | 'polyline' | 'line',
        private readonly callbacks: {
            onMeta?: (meta: { name?: string }) => void;
            onNode?: (node: any, index: number) => void;
            onEdge?: (edge: any, index: number) => void;
        },
    ) {}

    feed(accumulated: string) {
        if (!this.nameEmitted) {
            const nameMatch = accumulated.match(/"name"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            if (nameMatch?.[1]) {
                this.nameEmitted = true;
                try {
                    const decoded = JSON.parse(`"${nameMatch[1]}"`);
                    this.callbacks.onMeta?.({ name: decoded });
                } catch {
                    this.callbacks.onMeta?.({ name: nameMatch[1] });
                }
            }
        }

        const nodes = this.extractCompletedArrayObjects(accumulated, 'nodes');
        while (this.scannedNodesCount < nodes.length) {
            const rawNode = nodes[this.scannedNodesCount];
            const idx = this.scannedNodesCount;
            this.scannedNodesCount += 1;
            const built = this.buildProgressiveNode(rawNode, idx);
            if (built) {
                this.callbacks.onNode?.(built, idx);
            }
        }

        const edges = this.extractCompletedArrayObjects(accumulated, 'edges');
        while (this.scannedEdgesCount < edges.length) {
            const rawEdge = edges[this.scannedEdgesCount];
            const idx = this.scannedEdgesCount;
            this.scannedEdgesCount += 1;
            const built = this.buildProgressiveEdge(rawEdge, idx);
            if (built) {
                this.callbacks.onEdge?.(built, idx);
            }
        }
    }

    private extractCompletedArrayObjects(text: string, arrayKey: string): any[] {
        const keyPattern = new RegExp(`"${arrayKey}"\\s*:\\s*\\[`);
        const match = keyPattern.exec(text);
        if (!match) return [];

        const results: any[] = [];
        let i = match.index + match[0].length;
        let inString = false;
        let escaped = false;
        let braceDepth = 0;
        let bracketDepth = 1;
        let objStart = -1;

        for (; i < text.length; i++) {
            const ch = text[i];
            if (escaped) {
                escaped = false;
                continue;
            }
            if (ch === '\\' && inString) {
                escaped = true;
                continue;
            }
            if (ch === '"') {
                inString = !inString;
                continue;
            }
            if (inString) continue;

            if (ch === '[' && braceDepth === 0) {
                bracketDepth++;
            } else if (ch === ']' && braceDepth === 0) {
                bracketDepth--;
                if (bracketDepth === 0) break;
            } else if (ch === '{') {
                if (braceDepth === 0) objStart = i;
                braceDepth++;
            } else if (ch === '}') {
                braceDepth--;
                if (braceDepth === 0 && objStart !== -1) {
                    const snippet = text.slice(objStart, i + 1);
                    objStart = -1;
                    try {
                        results.push(JSON.parse(snippet));
                    } catch {
                        // ignore malformed partial slice
                    }
                }
            }
        }
        return results;
    }

    private buildProgressiveNode(n: any, idx: number): any | null {
        if (!n || typeof n !== 'object') return null;
        const allowedTypes = new Set(['start-node', 'rect', 'diamond', 'ai-agent', 'end-node']);
        const type = allowedTypes.has(n.type) ? n.type : 'rect';
        const id = String(n.id || `${type.replace('-', '_')}_${idx + 1}`).trim();
        const label =
            (typeof n.label === 'string' && n.label.trim()) ||
            (typeof n.text === 'string' && n.text.trim()) ||
            n.text?.value ||
            (type === 'start-node' ? '开始' : type === 'end-node' ? '结束' : type === 'diamond' ? '条件判断' : type === 'ai-agent' ? 'AI智能初审' : '人工审批');

        let properties = { ...(n.properties || {}) };
        if (type === 'rect') {
            properties = normalizeApproverProperties({ ...n, label, properties }, false, this.ctx);
            properties.width = properties.width || 130;
            properties.height = properties.height || 60;
        } else if (type === 'ai-agent') {
            const role = normalizeAgentRole(properties.agentRole);
            const validRole = AGENT_NAME_MAP.has(role) ? role : AGENT_ROLES.FINANCE_INVOICE;
            properties.agentRole = validRole;
            properties.agentRoleName = AGENT_NAME_MAP.get(validRole) || '财务-发票验真与查重初审专员';
            properties.riskThreshold = Math.min(100, Math.max(1, Number(properties.riskThreshold) || 80));
            properties = normalizeApproverProperties({ ...n, label, properties }, true, this.ctx);
            properties.width = properties.width || 190;
            properties.height = properties.height || 68;
        } else if (type === 'diamond') {
            properties.rx = properties.rx || 48;
            properties.ry = properties.ry || 32;
        } else {
            properties = {};
        }

        // 流式预览坐标：横向依次铺开，待 done 阶段由 layoutWorkflowGraph 按拓扑分行对齐
        const x = 160 + idx * 235;
        const y = 260;
        const halfW = type === 'start-node' || type === 'end-node' ? 20 : type === 'diamond' ? 50 : type === 'ai-agent' ? 95 : 65;
        const halfH = type === 'start-node' || type === 'end-node' ? 20 : 32;
        this.streamedNodePositions.set(id, { x, y, halfW, halfH });

        return {
            id,
            type,
            x,
            y,
            properties,
            text: { x, y, value: String(label) },
        };
    }

    private buildProgressiveEdge(e: any, idx: number): any | null {
        if (!e || typeof e !== 'object') return null;
        const sourceNodeId = String(e.sourceNodeId || '');
        const targetNodeId = String(e.targetNodeId || '');
        const sPos = this.streamedNodePositions.get(sourceNodeId);
        const tPos = this.streamedNodePositions.get(targetNodeId);
        if (!sPos || !tPos) return null;

        const sameOrBack = sPos.x >= tPos.x;
        const startPoint = sameOrBack ? { x: sPos.x, y: sPos.y + sPos.halfH } : { x: sPos.x + sPos.halfW, y: sPos.y };
        const endPoint = sameOrBack ? { x: tPos.x, y: tPos.y + tPos.halfH } : { x: tPos.x - tPos.halfW, y: tPos.y };
        const label = (typeof e.text === 'string' ? e.text : e.text?.value) || e.label || '';
        const props = { ...(e.properties || {}) };
        if (e.condition !== undefined && props.condition === undefined) props.condition = e.condition;
        if (e.isDefault !== undefined && props.isDefault === undefined) props.isDefault = Boolean(e.isDefault);
        props.branchType = props.isDefault ? 'default' : props.condition ? 'condition' : '';

        const edgeObj: any = {
            id: String(e.id || `edge_${idx + 1}`),
            type: this.edgeType,
            sourceNodeId,
            targetNodeId,
            startPoint,
            endPoint,
            properties: props,
        };
        if (label) {
            const dy = sPos.y !== tPos.y ? (tPos.y > sPos.y ? 14 : -14) : -12;
            edgeObj.text = {
                x: Math.round((startPoint.x + endPoint.x) / 2),
                y: Math.round((startPoint.y + endPoint.y) / 2) + dy,
                value: String(label),
            };
        }
        return edgeObj;
    }
}

export interface GenerateWorkflowStreamHooks {
    onThink?: (step: string, message: string) => void;
    onToken?: (delta: string, accumulated: string) => void;
    onAttemptStart?: (attempt: number, meta?: { name?: string }) => void;
    onStreamNode?: (node: any, index: number) => void;
    onStreamEdge?: (edge: any, index: number) => void;
    signal?: AbortSignal;
}

const SEMANTIC_PROP_KEYS = new Set([
    'assigneeType',
    'assignees',
    'deptSource',
    'targetOrgId',
    'leaderLevel',
    'selfApprovalStrategy',
    'roleId',
    'roleScope',
    'fieldKey',
    'fieldValueKind',
    'emptyFallback',
    'fallbackUserId',
    'approvalMode',
    'agentRole',
    'amountField',
    'riskThreshold',
    'specialAssigneeType',
    'specialApprovers',
    'specialDeptSource',
    'specialTargetOrgId',
    'specialLeaderLevel',
    'specialSelfApprovalStrategy',
    'specialRoleId',
    'specialRoleScope',
    'specialFieldKey',
    'specialFieldValueKind',
    'specialEmptyFallback',
    'specialFallbackUserId',
    'specialApprovalMode',
]);

function compactNodePropertiesForAi(rawProps: Record<string, any> = {}): Record<string, any> {
    const out: Record<string, any> = {};
    for (const key of Object.keys(rawProps)) {
        if (!SEMANTIC_PROP_KEYS.has(key)) continue;
        const val = rawProps[key];
        if (val === null || val === undefined || val === '') continue;
        if (Array.isArray(val) && val.length === 0) continue;
        out[key] = val;
    }
    return out;
}

/**
 * 调用项目统一的 useAgentLlm 流式生成并自动校验修复 LogicFlow 流程图
 */
export async function generateWorkflowWithAi(
    params: {
        prompt: string;
        edgeType?: 'bezier' | 'polyline' | 'line';
        currentGraph?: { nodes?: any[]; edges?: any[] } | null;
        currentName?: string;
    },
    ctx: WorkflowAiContext,
    validateWorkflowFn: (graphData: any) => string[],
    hooks?: GenerateWorkflowStreamHooks | ((step: string, message: string) => void),
): Promise<GeneratedWorkflowPayload> {
    const resolvedHooks: GenerateWorkflowStreamHooks =
        typeof hooks === 'function' ? { onThink: hooks } : hooks || {};
    const llm = useAgentLlm('审批流程架构师');
    const edgeType = params.edgeType || 'bezier';
    const workflowProviderOverride = process.env.WORKFLOW_AI_PROVIDER?.trim().toLowerCase() as
        | 'zhipu'
        | 'ollama'
        | 'deepseek'
        | 'openai'
        | undefined;
    const workflowModelOverride =
        process.env.AI_WORKFLOW_MODEL?.trim() || process.env.AI_ZP_WORKFLOW_MODEL?.trim() || undefined;
    const systemPrompt = buildSystemPrompt(ctx);

    const hasExisting = Array.isArray(params.currentGraph?.nodes) && params.currentGraph!.nodes!.length > 0;
    let userPrompt = '';
    if (hasExisting) {
        const simplifiedGraph = {
            nodes: params.currentGraph!.nodes!.map(n => ({
                id: n.id,
                type: n.type,
                label: n.text?.value || n.label || '',
                properties: compactNodePropertiesForAi(n.properties || {}),
            })),
            edges: (params.currentGraph!.edges || []).map(e => ({
                sourceNodeId: e.sourceNodeId,
                targetNodeId: e.targetNodeId,
                label: e.text?.value || e.label || '',
                condition: e.properties?.condition || '',
                isDefault: Boolean(e.properties?.isDefault),
            })),
        };
        resolvedHooks.onThink?.('refining', '已载入当前画布精简快照，正在推演拓扑重构与增量修改方案...');
        userPrompt = `你正在修改以下现有审批流程图，请严格按照用户最新要求重新规划节点连接并输出完整流程图 JSON：
当前模板名称：${params.currentName || '未命名流程'}
当前精简流程：
${JSON.stringify(simplifiedGraph)}

用户的最新修改要求：
「${params.prompt.trim()}」

【增量改图关键原则】
1. 仅复用仍保留节点的已有人员/AI配置（properties）；当顺序或分支条件变化时，**必须按新语义彻底重排 edges**！
2. **严禁混淆分支内的串联审批与不同分支的并联节点**：如果用户要求某条分支（例如“> 5000”）先由 A 审批、之后再由 B 审批，必须写为链式串联（diamond -> rect_A -> rect_B -> end-node），不要把 A 错误留在“<= 5000”分支上！另一条无需人工审批的分支可直接连向 end-node。
3. 废弃不再需要的旧节点与旧连线必须彻底删除，严禁残留无入边孤立节点。`;
    } else {
        userPrompt = `请根据以下业务审批规则设计完整可运行的审批流程图 JSON：\n「${params.prompt.trim()}」`;
    }

    const maxRepairRetries = 2;
    let lastRaw = '';
    let lastErrors: string[] = [];

    for (let attempt = 0; attempt <= maxRepairRetries; attempt++) {
        const promptToSend =
            attempt === 0
                ? userPrompt
                : `你上一次生成的流程图 JSON 未通过引擎校验，请立即修复以下错误并重新输出完整合法 JSON（不要解释文字）：
错误列表：
- ${lastErrors.join('\n- ')}

修复提示：
- 若出现“孤立节点”，且该节点是修改后废弃不再需要的旧节点，请直接从 nodes 中彻底删除它；如果是需要执行的节点，请将其正确接入 edges 主链路；
- 若出现普通节点多出边错误，请通过 diamond 条件网关分流。

原始需求：${params.prompt.trim()}
上一次输出：
${lastRaw.slice(0, 3500)}`;

        if (attempt > 0) {
            const msg = `流程校验发现问题，正在自动自愈重修第 ${attempt} 次 (${lastErrors[0]})...`;
            logger.warn(msg);
            resolvedHooks.onThink?.('repairing', msg);
        }

        let attemptStarted = false;
        const scanner = new StreamingWorkflowJsonScanner(ctx, edgeType, {
            onMeta: meta => {
                if (!attemptStarted) {
                    attemptStarted = true;
                    resolvedHooks.onAttemptStart?.(attempt, meta);
                }
                if (meta?.name) {
                    resolvedHooks.onThink?.('planning', `识别流程名称：《${meta.name}》，正在流式构建节点...`);
                }
            },
            onNode: (node, idx) => {
                if (!attemptStarted) {
                    attemptStarted = true;
                    resolvedHooks.onAttemptStart?.(attempt);
                }
                resolvedHooks.onStreamNode?.(node, idx);
                resolvedHooks.onThink?.('streaming_node', `已流式绘制节点 [${idx + 1}]：${node.text?.value || node.id}`);
            },
            onEdge: (edge, idx) => {
                resolvedHooks.onStreamEdge?.(edge, idx);
            },
        });

        let lastReasoningEmitLen = 0;
        lastRaw = await llm.callModelApi(systemPrompt, promptToSend, {
            temperature: attempt === 0 ? 0.2 : 0.1,
            timeoutMs: 250000,
            preferredProvider: workflowProviderOverride,
            model: workflowModelOverride,
            signal: resolvedHooks.signal,
            onReasoning: (_delta, accumulated) => {
                if (accumulated.length - lastReasoningEmitLen >= 80) {
                    const snippet = accumulated.slice(lastReasoningEmitLen).replace(/\s+/g, ' ').trim();
                    lastReasoningEmitLen = accumulated.length;
                    if (snippet) {
                        resolvedHooks.onThink?.('reasoning', `模型推理: ${snippet.slice(0, 72)}${snippet.length > 72 ? '...' : ''}`);
                    }
                }
            },
            onToken: (delta, accumulated) => {
                resolvedHooks.onToken?.(delta, accumulated);
                scanner.feed(accumulated);
            },
        });

        try {
            const parsed = llm.parseModelJson<Record<string, any>>(lastRaw);
            const result = normalizeAndValidateAiWorkflow(parsed, ctx, edgeType, validateWorkflowFn);
            if (result.valid && result.payload) {
                return result.payload;
            }
            lastErrors = result.errors;
        } catch (err: any) {
            lastErrors = [`JSON 解析失败: ${err?.message || '格式异常'}`];
        }
    }

    throw new Error(`AI 生成流程图未通过校验（已重试 ${maxRepairRetries} 次）: ${lastErrors.join('; ')}`);
}
