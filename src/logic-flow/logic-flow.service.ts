import { BadRequestException, HttpException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { CreateLogicFlowDto } from './dto/create-logic-flow.dto';
import { UpdateLogicFlowDto } from './dto/update-logic-flow.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { LogicFlow } from './entities/logic-flow.entity';
import { Repository, Brackets, DataSource } from 'typeorm';
import { FormDesign } from '../form-design/entities/form-design.entity';
import { ApprovalInstance } from './entities/approval-instance.entity';
import { Menu } from '../menus/entities/menu.entity';
import { InternalUser } from '../internalusers/entities/internaluser.entity';
import { Role } from '../role/entities/role.entity';
import { OrgManagement } from '../systemSetting/org-management/entities/org-management.entity';
import { InternalusersService } from '../internalusers/internalusers.service';
import { AgentFlowService } from '../agent-flow/agent-flow.service';
import { RedisService } from '../common/redis/redis.service';
import { extractAllAttachmentFiles } from '../common/utils/form-attachment.util';
import { SafeConditionEvaluator } from '../common/utils/safe-condition-evaluator.util';
import {
    extractApproverRuleFromNode,
    LogicFlowApproverResolver,
    validateApproverRuleForNode,
} from './logic-flow-approver.resolver';
import { NotificationService } from '../notification/notification.service';
import {
    delayForStream,
    generateWorkflowWithAi,
    layoutWorkflowGraph,
    WorkflowAiContext,
    WorkflowFormFieldContext,
} from './logic-flow-ai';
import { GenerateWorkflowDto } from './dto/generate-workflow.dto';
/**
 * 流程流转执行结果（严格类型定义，杜绝模糊 null 歧义与文本猜测）
 */
export interface FlowStepResult {
    isCompleted: boolean; // 是否到达结束事件终态
    status: '1' | '2' | '3'; // 1=待人工审批, 2=审批通过, 3=审批驳回
    currentNodeId: string | null; // 未完结时的停驻节点ID
    currentApproverId: number | null; // 未完结时的当前审批人ID (单人兼容)
    currentApprovers?: Record<string, any>[]; // 🌟 多人待办人状态列表 (用于会签与或签)
    approvalMode?: string; // 🌟 审批模式: 'or' (抢办/或签), 'and' (会签)
    finishReason?: string; // 终态结单原因或流转附言
}

@Injectable()
export class LogicFlowService implements OnModuleInit {
    private readonly logger = new Logger(LogicFlowService.name);

    constructor(
        @InjectRepository(LogicFlow)
        private logicFlowRepository: Repository<LogicFlow>,
        @InjectRepository(FormDesign)
        private formRepo: Repository<FormDesign>,
        @InjectRepository(ApprovalInstance)
        private instanceRepo: Repository<ApprovalInstance>,
        @Optional()
        @InjectRepository(Menu)
        private readonly menuRepo?: Repository<Menu>,
        private readonly internalusersService?: InternalusersService,
        private readonly agentFlowService?: AgentFlowService,
        @Optional()
        private readonly approverResolver?: LogicFlowApproverResolver,
        @Optional()
        private readonly notificationService?: NotificationService,
        @Optional()
        private readonly redisService?: RedisService,
        @Optional()
        private readonly dataSource?: DataSource,
    ) {}

    async onModuleInit(): Promise<void> {
        await this.ensureApprovedByMeMenu();
    }

    /**
     * 幂等确保工作台下存在「我已办的」菜单，并同步继承「我的待办」的角色授权
     */
    private async ensureApprovedByMeMenu(): Promise<void> {
        if (!this.menuRepo) return;
        try {
            const exists = await this.menuRepo.findOne({ where: { code: 'approvedByMe' } });
            if (exists) return;

            const parentMenu = await this.menuRepo.findOne({ where: { code: 'gzt' } });
            if (!parentMenu) return;

            const created = await this.menuRepo.save(
                this.menuRepo.create({
                    name: '我已办的',
                    url: 'approvedByMe',
                    parentId: parentMenu.id,
                    component: 'workbench/approvedByMe',
                    icon: 'Checked',
                    keepalive: '0',
                    vuepage: '1',
                    sorts: 3,
                    code: 'approvedByMe',
                    menutype: '1',
                    isscreen: '1',
                }),
            );

            const myAgentMenu = await this.menuRepo.findOne({ where: { code: 'myAgent' } });
            if (myAgentMenu) {
                await this.menuRepo.query(
                    'INSERT INTO role_menus_menu ("roleId", "menuId") SELECT "roleId", $1 FROM role_menus_menu WHERE "menuId" = $2 ON CONFLICT DO NOTHING',
                    [created.id, myAgentMenu.id],
                );
            }

            if (this.redisService) {
                await this.redisService.delPattern('menus:*');
            }
            this.logger.log(`已自动注册工作台菜单「我已办的」(id=${created.id})`);
        } catch (err: any) {
            this.logger.warn(`自动注册「我已办的」菜单跳过: ${err?.message || err}`);
        }
    }

    async create(createLogicFlowDto: CreateLogicFlowDto): Promise<LogicFlow> {
        // 🌟 1. 严格一对一校验：一个表单只能绑定一个流程模板，禁止重复绑定
        const currentWorkflowId = (createLogicFlowDto as any).id;
        await this.validateFormBindingUniqueness(createLogicFlowDto.formId, currentWorkflowId);

        const graphData = createLogicFlowDto.graphData || {};
        const nodes = graphData.nodes || [];
        console.log(nodes, 'nodes');
        const validationErrors = this.validateWorkflow(graphData);
        if (validationErrors.length > 0) {
            console.error('❌ 流程图验证失败：', validationErrors);
            throw new BadRequestException('流程图设计不完整：' + validationErrors.join('; '));
        }

        const getNodeText = (node: any) => node?.text?.value || '';

        // 查找开始节点 (start-node)
        const startNodeIndex = nodes.findIndex(n => n.type === 'start-node');
        if (startNodeIndex === -1) {
            throw new BadRequestException('流程图错误：必须包含一个“开始节点”(start-node)');
        }

        // 查找结束节点 (end-node)
        const endNodeIndex = nodes.findIndex(n => n.type === 'end-node');
        if (endNodeIndex === -1) {
            throw new BadRequestException('流程图错误：必须包含一个“结束节点”(end-node)');
        }

        // 节点人员配置校验已统一收口到 validateWorkflow -> validateApproverRuleForNode

        // 自动规范化节点数组顺序：将“开始节点”置于首位，将“结束节点”置于末尾
        const startNode = nodes.splice(startNodeIndex, 1)[0];
        const newEndIndex = nodes.findIndex(n => n.type === 'end-node');
        const endNode = nodes.splice(newEndIndex, 1)[0];
        nodes.unshift(startNode);
        nodes.push(endNode);

        const logicFlow = this.logicFlowRepository.create(createLogicFlowDto);
        return await this.logicFlowRepository.save(logicFlow);
    }

    async findAll(page?: number, pageSize: number = 10): Promise<{ data: LogicFlow[]; total: number }> {
        const [data, total] = await this.logicFlowRepository.findAndCount({
            skip: (page - 1) * pageSize,
            take: pageSize,
        });
        return { data: data, total };
    }

    async findOne(id: number): Promise<LogicFlow> {
        return await this.logicFlowRepository.findOneBy({ id: id });
    }

    async update(id: number, updateLogicFlowDto: UpdateLogicFlowDto) {
        console.log(id, 'id');
        // 🌟 1. 严格一对一校验：一个表单只能绑定一个流程模板，禁止重复绑定
        await this.validateFormBindingUniqueness(updateLogicFlowDto.formId, id);

        const existingData = await this.findOne(id);
        if (!existingData) {
            throw new HttpException('未找到流程', 404);
        }
        // 合并有效字段到原有数据
        const updatedData = Object.assign(existingData, updateLogicFlowDto);
        // 保存更新
        const result = await this.logicFlowRepository.save(updatedData);
        return result;
    }

    /**
     * 表单与流程模板的绑定校验
     * 🌟 设计变更：已放开"严格一对一"约束，允许一个表单绑定多个流程模板
     *   （便于同一表单对比不同流程设计，如串行多 Agent vs 并行合议 Agent）。
     *   发起审批时由前端显式选择 workflowId 决定走哪条流程；未显式传时后端默认取最新。
     * @param formId 关联表单 ID
     * @param currentWorkflowId 当前流程 ID (编辑更新时传入，保留参数兼容旧调用)
     */
    private async validateFormBindingUniqueness(formId?: number, currentWorkflowId?: number) {
        // 放开一对一约束：同一表单允许多流程绑定，不再拦截
        return;
    }

    /**
     * 按表单 ID 查询其绑定的所有流程模板（轻量列表，供前端发起审批时选择）
     */
    async findByFormId(formId: number): Promise<Partial<LogicFlow>[]> {
        if (!formId) return [];
        return await this.logicFlowRepository.find({
            where: { formId: Number(formId) },
            select: ['id', 'name', 'status', 'formId', 'updated_at'],
            order: { updated_at: 'DESC' },
        });
    }

    async remove(id: number) {
        const result = await this.logicFlowRepository.delete(id);
        if (result.affected === 0) {
            throw new HttpException('没找到流程', 404);
        }
    }
    // 历史审批记录
    async getApprovalHistory(id: number) {
        const instance = await this.instanceRepo.findOne({
            where: { id },
            relations: ['form', 'workflow'],
        });
        if (!instance) throw new BadRequestException('流程实例不存在');
        console.log(instance);
        const graphData = instance.graphSnapshot || instance.workflow?.graphData;
        if (!graphData) throw new BadRequestException('流程实例缺少流程图数据');
        const nodes = graphData.nodes || [];
        const edges = graphData.edges || [];

        // 1. 提取可能已经完成的 AI 审计数据，合并入 formData 进行执行路径计算
        const evalFormData = { ...instance.formData };
        const aiHistory = instance.approvalHistory?.find(h => h.type === 'ai-agent' || h.auditResult);
        if (aiHistory?.auditResult) {
            evalFormData.complianceScore = aiHistory.auditResult.complianceScore;
            evalFormData.ai_pass = aiHistory.auditResult.pass;
        }

        // 按实例的 formData 计算出“实际执行路径”，包含开始、diamond、rect、结束（按顺序）
        const pathNodes = this.buildExecutionPath(graphData, evalFormData);

        // 2. 只保留我们需要显示的节点（包含 ai-agent 智能体节点，排除 diamond 条件节点）
        let steps = await Promise.all(
            pathNodes
                .filter(node => node.type === 'rect' || node.type === 'ai-agent' || node.type === 'start-node' || node.type === 'end-node')
                .map(async node => {
                    if (node.type === 'ai-agent') {
                        const agentRole = node.properties?.agentRole || 'finance:invoice_audit';
                        const agentRoleName = node.properties?.agentRoleName || this.agentFlowService.getAgentRoleName(agentRole);
                        const agentReport = instance.formData?.aiAuditReports?.[agentRole];

                        // 查找该节点在 approvalHistory 中的 AI 执行历史与特批历史
                        const aiHistory = [...(instance.approvalHistory || [])].reverse().find(h => h.nodeId === node.id && h.type === 'ai-agent');
                        const specialHistory = [...(instance.approvalHistory || [])].reverse().find(h => h.nodeId === node.id && h.type === 'special-approval');

                        // 权威报告优先：formData.aiAuditReports 是最全面持久化的报告
                        const auditResult = agentReport?.auditResult || aiHistory?.auditResult || (agentReport?.score !== undefined ? agentReport : null);
                        const specialApproval = agentReport?.specialApproval || specialHistory?.specialApproval || (specialHistory ? {
                            approved: specialHistory.status === '2',
                            comment: specialHistory.comment,
                            approvedAt: specialHistory.approvedAt,
                            approverName: specialHistory.userName,
                        } : null);



                        const isSuspended = Boolean(
                            (aiHistory?.isSuspended || instance.formData?._isSuspended) &&
                            instance.currentNodeId === node.id &&
                            !specialApproval
                        );

                        let nodeStatus = '';
                        if (specialApproval) {
                            nodeStatus = specialApproval.approved ? '2' : '3';
                        } else if (aiHistory) {
                            nodeStatus = aiHistory.status;
                        } else if (node.id === instance.currentNodeId) {
                            nodeStatus = instance.status === '0' ? '0' : '1';
                        }

                        // 🌟 核心增强：关联查询人机协同特批人 (HITL) 姓名（优先使用运行时动态解析出的特批人列表）
                        const resolvedSpecialList = Array.isArray(instance.formData?._resolvedSpecialApprovers?.[node.id])
                            ? instance.formData._resolvedSpecialApprovers[node.id]
                            : [];
                        let specialApproverName =
                            resolvedSpecialList.length > 0
                                ? resolvedSpecialList.map((u: any) => u.name).join(', ')
                                : node.properties?.specialApproverName || null;
                        const specialApproverId =
                            Number(resolvedSpecialList[0]?.id) || Number(node.properties?.specialApproverId) || 0;
                        if (specialApproverId && !specialApproverName) {
                            const approverUser = await this.internalusersService.findUserSimple(specialApproverId);
                            if (approverUser) {
                                specialApproverName = approverUser.name || approverUser.username;
                            }
                        }
                        if (!specialApproverName && node.properties?.specialAssigneeLabel) {
                            specialApproverName = node.properties.specialAssigneeLabel;
                        }

                        return {
                            nodeId: node.id,
                            title: node.text?.value || 'AI智能初审',
                            type: 'ai-agent',
                            assignee: node.properties?.assignee,
                            properties: {
                                ...(node.properties || {}),
                                specialApproverId: specialApproverId || undefined,
                                specialApproverName: specialApproverName || undefined,
                            },
                            specialApproverId: specialApproverId || undefined,
                            specialApproverName: specialApproverName || undefined,
                            status: nodeStatus,
                            userName: agentRoleName, // 必须是智能体角色名，不能被特批人姓名覆盖
                            approvedAt: this.formatDateString(specialApproval?.approvedAt || aiHistory?.approvedAt),
                            comment: specialApproval ? specialApproval.comment : (agentReport?.summary || aiHistory?.comment || auditResult?.summary || null),
                            auditResult: auditResult,
                            specialApproval: specialApproval ? {
                                ...specialApproval,
                                approvedAt: this.formatDateString(specialApproval.approvedAt),
                            } : null,
                            isSuspended: isSuspended,
                        };
                    }

                    // 普通节点与起止事件 (rect, start-node, end-node)
                    const nodeHistories = (instance.approvalHistory || [])
                        .filter(h => h.nodeId === node.id || (node.type === 'start-node' && h.nodeId === 'start') || (node.type === 'end-node' && h.nodeId === 'end'))
                        .map(h => ({
                            userId: Number(h.approverId || h.userId || 0),
                            userName: h.userName,
                            status: h.status,
                            comment: h.comment,
                            auditResult: h.auditResult,
                            approvedAt: this.formatDateString(h.approvedAt),
                        }));

                    const history = [...nodeHistories].reverse()[0];
                    const isCurrent = node.id === instance.currentNodeId;

                    let records: any[] = [];
                    if (node.type === 'rect') {
                        if (isCurrent && Array.isArray(instance.currentApprovers) && instance.currentApprovers.length > 0) {
                            // 1. 当前节点正在审批中：以 currentApprovers 为框架，补充历史审批结果
                            records = instance.currentApprovers.map(item => {
                                const matched = nodeHistories.find(h => h.userId === Number(item.userId));
                                const status = matched ? matched.status : item.status;
                                return {
                                    userId: Number(item.userId),
                                    userName: item.userName,
                                    status: status === 'approved' ? '2' : status === 'rejected' ? '3' : status,
                                    comment: matched?.comment || item.comment || null,
                                    approvedAt: matched?.approvedAt || this.formatDateString(item.operateTime) || null,
                                };
                            });
                        } else if (nodeHistories.length > 0) {
                            // 2. 节点已审批结束（例如会签全员审批完成）
                            records = nodeHistories;
                        } else if (Array.isArray(node.properties?.assignees) && node.properties.assignees.length > 0) {
                            // 3. 尚未流转到的后续审批节点
                            records = await Promise.all(
                                node.properties.assignees.map(async (uid: any) => {
                                    const u = await this.internalusersService.findUserSimple(Number(uid));
                                    return {
                                        userId: Number(uid),
                                        userName: u?.name || u?.username || `用户${uid}`,
                                        status: '0',
                                        comment: null,
                                        approvedAt: null,
                                    };
                                })
                            );
                        }
                    }

                    let assigneeName = history?.userName || null;
                    if (!assigneeName) {
                        const rectRule = node.type === 'rect' ? extractApproverRuleFromNode(node) : null;
                        if (rectRule && rectRule.assigneeType !== 'user') {
                            assigneeName = node.properties?.assigneeLabel || node.properties?.assigneeName || '动态审批人';
                        } else if (node.properties?.assigneeName) {
                            assigneeName = node.properties.assigneeName;
                        }
                    }
                    if (!assigneeName) {
                        const assignees = node.properties?.assignees;
                        if (Array.isArray(assignees) && assignees.length > 0) {
                            const users = await Promise.all(
                                assignees.map(uid => this.internalusersService.findUserSimple(uid)),
                            );
                            const validNames = users.filter(Boolean).map(u => u.name || u.username);
                            if (validNames.length > 0) {
                                assigneeName = validNames.join(', ');
                            }
                        } else if (node.properties?.assignee) {
                            const user = await this.internalusersService.findUserSimple(node.properties.assignee);
                            if (user) {
                                assigneeName = user.name || user.username;
                            }
                        }
                    }

                    return {
                        nodeId: node.id,
                        title: node.text?.value || '未知节点',
                        type: node.type,
                        assignee: node.properties?.assignee,
                        assignees: node.properties?.assignees || (node.properties?.assignee ? [node.properties.assignee] : []),
                        approvalMode: node.properties?.approvalMode || (isCurrent ? instance.approvalMode : undefined) || 'or',
                        currentApprovers: isCurrent ? (instance.currentApprovers || []) : undefined,
                        records: records.length > 0 ? records : undefined,
                        properties: {
                            ...(node.properties || {}),
                            assigneeName: assigneeName || undefined,
                        },
                        status: history ? history.status : isCurrent ? (instance.status === '0' ? '0' : '1') : '',
                        userName: (records.length > 1 ? records.map(r => r.userName).join(', ') : assigneeName),
                        approvedAt: this.formatDateString(history ? history.approvedAt : null),
                        comment: history ? history.comment : null,
                        auditResult: history?.auditResult || null,
                        isSuspended: false,
                    };
                }),
        );
        // 结束节点状态校准：直接与流程实例终态 instance.status 保持一致
        if (steps[steps.length - 1]?.type === 'end-node') {
            if (instance.status === '2') {
                steps[steps.length - 1].status = '2';
            } else if (instance.status === '3') {
                steps[steps.length - 1].status = '3';
            }
        }

        const currentNode = nodes.find(n => n.id === instance.currentNodeId);

        // 🌟 关联查询当前停驻节点的当前审批人/特批人姓名
        let currentApproverName: string | null = null;
        if (instance.currentApproverId) {
            const approverUser = await this.internalusersService.findUserSimple(instance.currentApproverId);
            if (approverUser) {
                currentApproverName = approverUser.name || approverUser.username;
            }
        }

        return {
            instanceId: instance.id,
            formId: instance.formId,
            workflowId: instance.workflowId,
            title: instance.title,
            status: instance.status,
            currentNodeId: instance.currentNodeId,
            currentNodeType: currentNode?.type || null,
            currentApproverId: instance.currentApproverId,
            currentApproverName,
            currentApprovers: instance.currentApprovers || null,
            approvalMode: instance.approvalMode || null,
            isSuspended: Boolean(instance.formData?._isSuspended && instance.currentNodeId),
            formData: instance.formData,
            formSchemaSnapshot: instance.formSchemaSnapshot || null,
            uiConfigSnapshot: instance.uiConfigSnapshot || null,
            steps,
            edges,
        };
    }

    /**
     * 按 formData 从“开始”节点向下遍历出实际执行路径（包含节点对象，按顺序）
     * - 遇到 diamond (排他网关)：使用 resolveConditionBranchEdge 多条件仲裁
     * - 遇到 rect / ai-agent / start-node：取唯一出边
     * - 防止死循环（visited 检测 + safety 上限，均为严格抛异常，绝不静默丢失）
     */
    private buildExecutionPath(graphData: any, formData: Record<string, any>): any[] {
        const nodes = graphData.nodes || [];
        const edges = graphData.edges || [];
        const nodeMap = new Map(nodes.map((n: any) => [n.id, n]));

        const startNode = nodes.find((n: any) => n.type === 'start-node');
        if (!startNode) throw new BadRequestException('流程起始节点(start-node)缺失');

        const path: any[] = [];
        let currentNodeId: string | null = startNode.id;
        const visited = new Set<string>();
        let safety = 0;

        while (currentNodeId) {
            safety++;
            if (safety > 200) {
                throw new BadRequestException('流程执行超过最大节点数 (200)，可能存在循环引用或流程设计异常');
            }
            if (visited.has(currentNodeId)) {
                throw new BadRequestException(`流程存在循环引用，节点：${currentNodeId}`);
            }
            visited.add(currentNodeId);

            const currentNode = nodeMap.get(currentNodeId) as any;
            if (!currentNode) {
                throw new BadRequestException(`流程节点不存在：${currentNodeId}`);
            }
            path.push(currentNode);

            // 如果是结束节点，正常结束
            if (currentNode.type === 'end-node') {
                break;
            }

            // 找出出边
            const outgoing = edges.filter((e: any) => e.sourceNodeId === currentNodeId);
            if (!outgoing || outgoing.length === 0) {
                throw new BadRequestException(`节点【${currentNode.text?.value || currentNode.id}】没有连接后续节点`);
            }

            if (currentNode.type === 'diamond') {
                // 🌟 工业级排他网关：使用统一多条件仲裁器
                const branchEdge = this.resolveConditionBranchEdge(currentNode, outgoing, formData);
                currentNodeId = branchEdge.targetNodeId;
                continue;
            } else {
                // rect / ai-agent / start-node：普通节点应仅有一条有效出边
                if (outgoing.length > 1) {
                    console.warn(`⚠️ [流程引擎] 普通节点【${currentNode.text?.value || currentNode.id}】存在 ${outgoing.length} 条出边，取第一条`);
                }
                currentNodeId = outgoing[0].targetNodeId;
                continue;
            }
        }

        return path;
    }

    // 发起审批
    async startWorkflow(formId: number, formData: Record<string, any>, userId: number, workflowId?: number) {
        console.log('startWorkflow', formId, formData, userId, workflowId);
        const form = await this.formRepo.findOne({ where: { id: formId } });
        if (!form) throw new BadRequestException('表单不存在');

        // 优先使用显式指定的 workflowId；若未传，则取当前表单下最新保存/修改的有效流程模板
        const workflow = workflowId
            ? await this.logicFlowRepository.findOne({ where: { id: workflowId } })
            : await this.logicFlowRepository.findOne({
                where: { formId },
                order: { updated_at: 'DESC', id: 'DESC' },
            });
        if (!workflow) throw new BadRequestException('未找到关联的审批流程');

        const graphData = workflow.graphData;
        const startNode = (graphData.nodes || []).find(node => node.type === 'start-node');
        if (!startNode) throw new BadRequestException('流程起始节点(start-node)缺失');

        const endNode = (graphData.nodes || []).find(node => node.type === 'end-node');
        if (!endNode) throw new BadRequestException('流程结束节点(end-node)缺失');

        // 查询申请人姓名
        const userName = await this.internalusersService.findOne(userId);
        formData.applicantName = userName?.name || '申请人';
        const title = `${form.name}申请 - ${new Date().toLocaleDateString()}`;

        let approvalHistory: any[] = [];
        approvalHistory.push({
            nodeId: 'start',
            userName: userName.name,
            userId,
            approvedAt: this.formatDate(new Date()),
        });

        // 1. 先快速创建并持久化审批实例（初始状态为 0=AI审核中），生成 instanceId
        const instance = this.instanceRepo.create({
            title,
            formData,
            status: '0', // 0=AI审核中/处理中, 1=待人工审批, 2=通过, 3=拒绝
            currentNodeId: startNode.id,
            applicantId: userId,
            userName: userName.name,
            approvalHistory,
            workflowId: workflow.id,
            graphSnapshot: graphData ? JSON.parse(JSON.stringify(graphData)) : null, // 🌟 固化流程图快照深拷贝，彻底解耦
            formSchemaSnapshot: form.schema ? (typeof form.schema === 'string' ? JSON.parse(form.schema) : form.schema) : null, // 🌟 固化表单结构排版快照
            uiConfigSnapshot: form.ui_config ? JSON.parse(JSON.stringify(form.ui_config)) : null, // 🌟 固化表单 UI 配置快照
            formId: form.id,
            currentApproverId: null,
        });

        await this.instanceRepo.save(instance);

        // 2. 🚀 核心异步化改造：后台异步流转 AI 智能体与审批节点（解放 HTTP 接口，秒级返回前端）
        setImmediate(async () => {
            try {
                console.log(`🚀 [流程引擎] 实例 #${instance.id} 开始在后台异步执行 AI 审计与流程流转...`);
                // 递归流转（包括调用 AI Agent 审计，调用 LangGraph，评估条件分支等）
                const stepResult = await this.traverseToNextApprovalNode(
                    graphData,
                    startNode.id,
                    instance.formData,
                    instance.approvalHistory,
                    instance.id,
                );

                this.applyStepResultToInstance(instance, stepResult, graphData?.nodes || []);

                if (await this.isInstanceWithdrawn(instance.id)) {
                    this.logger.log(`实例 #${instance.id} 在后台异步执行期间已被撤回，忽略覆盖保存与通知推送`);
                    return;
                }

                // 将 AI 审查后的表单数据、审查报告历史、当前节点及状态更新入库
                await this.instanceRepo.save(instance);
                await this.dispatchInstanceNotifications(instance, stepResult);
                console.log(`✅ [流程引擎] 实例 #${instance.id} 后台异步流转完成，当前状态: ${instance.status} (${stepResult.isCompleted ? (instance.status === '2' ? '自动通过完结' : '自动驳回完结') : `已流转至审批人 ID: ${instance.currentApproverId}`})`);
            } catch (asyncErr) {
                if (await this.isInstanceWithdrawn(instance.id)) return;
                console.error(`❌ [流程引擎] 实例 #${instance.id} 后台异步流转发生异常:`, asyncErr);
                instance.status = '3';
                instance.currentNodeId = null;
                instance.currentApproverId = null;
                instance.currentApprovers = null;
                instance.approvalHistory.push({
                    nodeId: 'system_error',
                    title: '系统流转异常',
                    type: 'error',
                    userName: '系统告警',
                    comment: `流程后台异步执行异常: ${asyncErr.message}`,
                    approvedAt: this.formatDate(new Date()),
                });
                instance.approvalHistory = [...instance.approvalHistory];
                await this.instanceRepo.save(instance);
            }
        });

        // 3. ⚡ 立即向前端返回成功响应（耗时仅数十毫秒，前端无任何卡顿！）
        return {
            instanceId: instance.id,
            workflowName: workflow.name,
            status: '0',
            message: '申请已成功提交，AI 正在后台进行智能合规初审...',
        };
    }

    // 获取我的审批流程数据 (轻量列表，不返回 formData/approvalHistory/form，详情由 detail 接口获取)
    async getMyInstances(userId: number, page?: number, pageSize: number = 10, title?: string): Promise<{ data: Partial<ApprovalInstance>[]; total: number }> {
        const pageNum = page && Number(page) > 0 ? Number(page) : 1;
        const size = pageSize && Number(pageSize) > 0 ? Number(pageSize) : 10;
        const qb = this.instanceRepo.createQueryBuilder('instance')
            .where('instance.applicantId = :applicantId', { applicantId: Number(userId) })
            .select([
                'instance.id',
                'instance.title',
                'instance.status',
                'instance.currentNodeId',
                'instance.applicantId',
                'instance.userName',
                'instance.workflowId',
                'instance.formId',
                'instance.currentApproverId',
                'instance.created_at',
                'instance.updated_at',
            ])
            .skip((pageNum - 1) * size)
            .take(size)
            .orderBy('instance.id', 'DESC');

        if (title && title.trim()) {
            qb.andWhere('instance.title ILIKE :title', { title: `%${title.trim()}%` });
        }

        const [data, total] = await qb.getManyAndCount();
        return { data, total };
    }

    /**
     * 构建「我的待办」基础查询条件（单人待办 + 会签/或签多人待办）
     */
    private createMyTodoQuery(targetUserId: number, title?: string) {
        const qb = this.instanceRepo
            .createQueryBuilder('instance')
            .where('instance.status = :status', { status: '1' })
            .andWhere(
                new Brackets(sub => {
                    // 1. 历史单人待办兼容（无 currentApprovers 时匹配单人字段）
                    sub.where('(instance.currentApprovers IS NULL AND instance.currentApproverId = :targetUserId)', {
                        targetUserId,
                    })
                        // 2. 会签/或签多人待办（PostgreSQL JSONB 数组对象包含检索，兼容数字与字符串 userId）
                        .orWhere(
                            `instance.currentApprovers @> jsonb_build_array(jsonb_build_object('userId', CAST(:targetUserId AS integer), 'status', 'pending'))`,
                            { targetUserId },
                        )
                        .orWhere(
                            `instance.currentApprovers @> jsonb_build_array(jsonb_build_object('userId', CAST(:targetUserIdStr AS text), 'status', 'pending'))`,
                            { targetUserIdStr: String(targetUserId) },
                        );
                }),
            );

        if (title && title.trim()) {
            qb.andWhere('instance.title ILIKE :title', { title: `%${title.trim()}%` });
        }
        return qb;
    }

    /**
     * 构建「我已办的」基础查询条件
     */
    private createMyDoneQuery(targetUserId: number, title?: string) {
        const qb = this.instanceRepo.createQueryBuilder('instance').where(
            new Brackets(sub => {
                sub.where(`instance.approvalHistory @> jsonb_build_array(jsonb_build_object('approverId', CAST(:uidNum AS integer)))`, {
                    uidNum: targetUserId,
                })
                    .orWhere(`instance.approvalHistory @> jsonb_build_array(jsonb_build_object('approverId', CAST(:uidStr AS text)))`, {
                        uidStr: String(targetUserId),
                    })
                    .orWhere(
                        `instance.approvalHistory @> jsonb_build_array(jsonb_build_object('specialApproval', jsonb_build_object('approverId', CAST(:uidNum AS integer))))`,
                        { uidNum: targetUserId },
                    );
            }),
        );

        if (title && title.trim()) {
            qb.andWhere('instance.title ILIKE :title', { title: `%${title.trim()}%` });
        }
        return qb;
    }

    /**
     * 内存精准校准：确保多人会签/或签节点下本人状态确为 pending
     */
    private filterPendingTodoItems(rows: ApprovalInstance[], targetUserId: number): ApprovalInstance[] {
        return rows.filter(item => {
            const approvers = item.currentApprovers;
            if (Array.isArray(approvers) && approvers.length > 0) {
                const myItem = approvers.find(a => Number(a.userId) === targetUserId);
                return Boolean(myItem && myItem.status === 'pending');
            }
            return Number(item.currentApproverId) === targetUserId;
        });
    }

    /**
     * 轻量标注待办单据的 AI HITL 特批挂起状态，避免列表接口拉取完整 formData 大字段
     */
    private async attachTodoSuspendedFlag<T extends Partial<ApprovalInstance>>(
        rows: T[],
    ): Promise<Array<T & { isSuspended: boolean }>> {
        if (!Array.isArray(rows) || rows.length === 0) {
            return [];
        }
        const ids = rows.map(r => Number(r.id)).filter(id => Number.isFinite(id) && id > 0);
        let suspendedIdSet = new Set<number>();

        if (ids.length > 0) {
            try {
                const hitRows = await this.instanceRepo
                    .createQueryBuilder('instance')
                    .select('instance.id', 'id')
                    .where('instance.id IN (:...ids)', { ids })
                    .andWhere(`COALESCE(instance.formData->>'_isSuspended', 'false') = 'true'`)
                    .getRawMany();
                suspendedIdSet = new Set(hitRows.map(r => Number(r.id)));
            } catch {
                // 降级兼容：若测试 mock 未实现 getRawMany 则回退读取行内 formData
                suspendedIdSet = new Set(rows.filter(r => Boolean((r as any)?.formData?._isSuspended)).map(r => Number(r.id)));
            }
        }

        return rows.map(item => ({
            ...item,
            isSuspended: Boolean((item as any)?.formData?._isSuspended) || suspendedIdSet.has(Number(item.id)),
        }));
    }

    // 获取我的代办任务列表 (支持单人待办 + 会签/或签多人待办)
    async getMyTodoInstances(
        userId: number,
        page?: number,
        pageSize: number = 10,
        title?: string,
    ): Promise<{ data: Array<Partial<ApprovalInstance> & { isSuspended: boolean }>; total: number }> {
        const targetUserId = Number(userId);
        if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
            return { data: [], total: 0 };
        }
        const pageNum = page && Number(page) > 0 ? Number(page) : 1;
        const size = pageSize && Number(pageSize) > 0 ? Number(pageSize) : 10;

        const [data, total] = await this.createMyTodoQuery(targetUserId, title)
            .select([
                'instance.id',
                'instance.title',
                'instance.status',
                'instance.currentNodeId',
                'instance.applicantId',
                'instance.userName',
                'instance.workflowId',
                'instance.formId',
                'instance.currentApproverId',
                'instance.approvalMode',
                'instance.currentApprovers',
                'instance.created_at',
                'instance.updated_at',
            ])
            .skip((pageNum - 1) * size)
            .take(size)
            .orderBy('instance.id', 'DESC')
            .getManyAndCount();

        const filteredData = this.filterPendingTodoItems(data, targetUserId);
        const enrichedData = await this.attachTodoSuspendedFlag(filteredData);

        return { data: enrichedData, total };
    }

    /**
     * 获取首页实时业务驾驶舱个人汇总统计与最近待办快捷列表
     */
    async getWorkbenchSummary(
        userId: number,
        recentLimit: number = 5,
    ): Promise<{
        todoCount: number;
        hitlPendingCount: number;
        inProgressInitiatedCount: number;
        doneCount: number;
        recentTodos: Array<Partial<ApprovalInstance> & { isSuspended: boolean }>;
    }> {
        const targetUserId = Number(userId);
        if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
            return {
                todoCount: 0,
                hitlPendingCount: 0,
                inProgressInitiatedCount: 0,
                doneCount: 0,
                recentTodos: [],
            };
        }

        const safeLimit = Math.min(10, Math.max(1, Number(recentLimit) || 5));

        const todoListQb = this.createMyTodoQuery(targetUserId)
            .select([
                'instance.id',
                'instance.title',
                'instance.status',
                'instance.currentNodeId',
                'instance.applicantId',
                'instance.userName',
                'instance.workflowId',
                'instance.formId',
                'instance.currentApproverId',
                'instance.approvalMode',
                'instance.currentApprovers',
                'instance.created_at',
                'instance.updated_at',
            ])
            .take(safeLimit)
            .orderBy('instance.id', 'DESC');

        const hitlTodoCountQb = this.createMyTodoQuery(targetUserId).andWhere(
            `COALESCE(instance.formData->>'_isSuspended', 'false') = 'true'`,
        );

        const inProgressInitiatedQb = this.instanceRepo
            .createQueryBuilder('instance')
            .where('instance.applicantId = :applicantId', { applicantId: targetUserId })
            .andWhere('instance.status IN (:...statuses)', { statuses: ['0', '1'] });

        const doneCountQb = this.createMyDoneQuery(targetUserId);

        const [[rawTodos, todoCount], hitlPendingCount, inProgressInitiatedCount, doneCount] = await Promise.all([
            todoListQb.getManyAndCount(),
            hitlTodoCountQb.getCount().catch(() => 0),
            inProgressInitiatedQb.getCount(),
            doneCountQb.getCount(),
        ]);

        const filteredTodos = this.filterPendingTodoItems(rawTodos, targetUserId);
        const recentTodos = await this.attachTodoSuspendedFlag(filteredTodos);

        return {
            todoCount,
            hitlPendingCount,
            inProgressInitiatedCount,
            doneCount,
            recentTodos,
        };
    }

    /**
     * 获取「我已办的」历史审批列表（匹配 approvalHistory 中留有本人审批或特批决策记录的流程实例）
     */
    async getMyDoneInstances(
        userId: number,
        page?: number,
        pageSize: number = 10,
        title?: string,
    ): Promise<{ data: any[]; total: number }> {
        const targetUserId = Number(userId);
        if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
            return { data: [], total: 0 };
        }
        const pageNum = page && Number(page) > 0 ? Number(page) : 1;
        const size = pageSize && Number(pageSize) > 0 ? Number(pageSize) : 10;

        const [rows, total] = await this.createMyDoneQuery(targetUserId, title)
            .select([
                'instance.id',
                'instance.title',
                'instance.status',
                'instance.currentNodeId',
                'instance.applicantId',
                'instance.userName',
                'instance.workflowId',
                'instance.formId',
                'instance.approvalHistory',
                'instance.created_at',
                'instance.updated_at',
            ])
            .skip((pageNum - 1) * size)
            .take(size)
            .orderBy('instance.id', 'DESC')
            .getManyAndCount();
        const data = rows.map(item => {
            const histories = Array.isArray(item.approvalHistory) ? item.approvalHistory : [];
            const myDecision =
                [...histories]
                    .reverse()
                    .find(
                        h =>
                            (Number(h?.approverId) === targetUserId ||
                                Number(h?.specialApproval?.approverId) === targetUserId) &&
                            h?.nodeId !== 'start' &&
                            h?.type !== 'withdraw' &&
                            h?.type !== 'error',
                    ) || null;

            return {
                id: item.id,
                title: item.title,
                status: item.status,
                currentNodeId: item.currentNodeId,
                applicantId: item.applicantId,
                userName: item.userName,
                workflowId: item.workflowId,
                formId: item.formId,
                created_at: item.created_at,
                updated_at: item.updated_at,
                myDecision: myDecision
                    ? {
                          status: myDecision.status,
                          comment: myDecision.comment || '',
                          approvedAt: this.formatDateString(myDecision.approvedAt),
                          title: myDecision.title || (myDecision.type === 'special-approval' ? 'AI人工特批' : '节点审批'),
                      }
                    : null,
            };
        });

        return { data, total };
    }

    /**
     * 发起人主动撤回未完结流程（状态置为 4=已撤回）
     */
    async withdrawInstance(
        instanceId: number,
        currentUser: { userId: number; userName?: string },
        reason?: string,
    ) {
        const targetUserId = Number(currentUser?.userId);
        const instance = await this.instanceRepo.findOne({ where: { id: Number(instanceId) } });
        if (!instance) {
            throw new BadRequestException('流程实例不存在');
        }
        if (Number(instance.applicantId) !== targetUserId) {
            throw new BadRequestException('只有流程发起人本人才能撤回该申请');
        }
        if (!['0', '1'].includes(String(instance.status))) {
            throw new BadRequestException('当前流程已处理完结，无法撤回');
        }

        const pendingApproverIds = this.collectActiveApproverIds(instance);
        const actorUser = await this.internalusersService?.findUserSimple(targetUserId);
        const actorName = currentUser?.userName || actorUser?.name || instance.userName || '申请人';

        instance.status = '4';
        instance.currentNodeId = null;
        instance.currentApproverId = null;
        instance.currentApprovers = null;
        if (instance.formData && typeof instance.formData === 'object') {
            delete instance.formData._isSuspended;
            delete instance.formData._suspendedNodeId;
            delete instance.formData._suspendedSuspendInfo;
            delete instance.formData._suspendedAgentRole;
            instance.formData = { ...instance.formData };
        }

        const historyList = Array.isArray(instance.approvalHistory) ? [...instance.approvalHistory] : [];
        historyList.push({
            nodeId: 'withdraw',
            title: '发起人撤回',
            type: 'withdraw',
            userName: actorName,
            status: '4',
            comment: reason?.trim() || '申请人主动撤回流程',
            approvedAt: this.formatDate(new Date()),
        });
        instance.approvalHistory = historyList;

        const saved = await this.instanceRepo.save(instance);

        if (this.notificationService && pendingApproverIds.length > 0) {
            await this.notificationService.notifyUsers({
                userIds: pendingApproverIds,
                type: 'info',
                title: '待办流程已撤回',
                content: `申请人「${actorName}」已撤回《${instance.title}》，该待办无需继续处理。`,
                bizType: 'workflow',
                bizId: instance.id,
                targetComponent: 'workbench/myAgent',
            });
        }

        return {
            id: saved.id,
            status: saved.status,
            message: '流程已成功撤回',
        };
    }

    /**
     * 发起人一键催办当前停驻审批人（复用站内信与 SSE 实时推送，内置 3 分钟冷却防刷）
     */
    async urgeInstance(
        instanceId: number,
        currentUser: { userId: number; userName?: string },
        message?: string,
    ) {
        const targetUserId = Number(currentUser?.userId);
        const instance = await this.instanceRepo.findOne({ where: { id: Number(instanceId) } });
        if (!instance) {
            throw new BadRequestException('流程实例不存在');
        }
        if (Number(instance.applicantId) !== targetUserId) {
            throw new BadRequestException('只有流程发起人本人才能发起催办');
        }
        if (String(instance.status) === '0') {
            throw new BadRequestException('AI 正在后台进行合规初审，请稍候后再操作');
        }
        if (String(instance.status) !== '1') {
            throw new BadRequestException('当前流程已结束，无需催办');
        }

        const approverIds = this.collectActiveApproverIds(instance);
        if (approverIds.length === 0) {
            throw new BadRequestException('未找到当前节点待审批人，无法发送催办提醒');
        }

        const now = Date.now();
        const cooldownMs = 3 * 60 * 1000;
        const lastUrgeAt = Number(instance.formData?._lastUrgeAt || 0);
        if (lastUrgeAt > 0 && now - lastUrgeAt < cooldownMs) {
            const remainSeconds = Math.max(1, Math.ceil((cooldownMs - (now - lastUrgeAt)) / 1000));
            throw new BadRequestException(`催办过于频繁，请 ${remainSeconds} 秒后再试`);
        }

        instance.formData = {
            ...(instance.formData || {}),
            _lastUrgeAt: now,
        };
        await this.instanceRepo.save(instance);

        const actorUser = await this.internalusersService?.findUserSimple(targetUserId);
        const actorName = currentUser?.userName || actorUser?.name || instance.userName || '申请人';
        const customSuffix = message && message.trim() ? `（催办附言：${message.trim()}）` : '';

        if (this.notificationService) {
            await this.notificationService.notifyUsers({
                userIds: approverIds,
                type: 'todo',
                title: '紧急催办提醒',
                content: `申请人「${actorName}」催办了《${instance.title}》${customSuffix}，请您尽快审批处理。`,
                bizType: 'workflow',
                bizId: instance.id,
                targetComponent: 'workbench/myAgent',
            });
        }

        return {
            id: instance.id,
            notifiedUserIds: approverIds,
            cooldownSeconds: 180,
            message: '已向当前审批人发送催办提醒',
        };
    }

    private async isInstanceWithdrawn(instanceId: number): Promise<boolean> {
        const latest = await this.instanceRepo.findOne({
            where: { id: Number(instanceId) },
            select: ['id', 'status'],
        });
        return String(latest?.status) === '4';
    }

    private collectActiveApproverIds(instance: ApprovalInstance): number[] {
        const approvers = Array.isArray(instance.currentApprovers) ? instance.currentApprovers : [];
        if (approvers.length > 0) {
            const pendingIds = approvers
                .filter(a => a.status === 'pending')
                .map(a => Number(a.userId))
                .filter(id => Number.isFinite(id) && id > 0);
            if (pendingIds.length > 0) {
                return Array.from(new Set(pendingIds));
            }
        }
        const singleId = Number(instance.currentApproverId);
        return Number.isFinite(singleId) && singleId > 0 ? [singleId] : [];
    }

    // 处理审批(同意、拒绝)
    async approve(id: number, userId: number, status: string, comment: string) {
        const instance = await this.instanceRepo.findOne({
            where: { id },
            relations: ['workflow'],
        });

        if (!instance) throw new BadRequestException('流程实例不存在');
        if (instance.status != '1') throw new BadRequestException('该任务已处理，不可重复操作');

        // 🌟 待办审批人权限校验 (同时兼容单人模式与会签/或签多人模式)
        const currentApprovers = Array.isArray(instance.currentApprovers) ? instance.currentApprovers : [];
        const isSingleApprover = Number(instance.currentApproverId) === Number(userId);
        const myApproverItem = currentApprovers.find(item => Number(item.userId) === Number(userId));

        if (!isSingleApprover && !myApproverItem) {
            throw new BadRequestException('你不是该审批任务的当前审批人');
        }
        if (myApproverItem && myApproverItem.status !== 'pending') {
            throw new BadRequestException('你已完成该节点的审批，不可重复操作');
        }

        const graphData = instance.graphSnapshot || instance.workflow?.graphData;
        if (!graphData) throw new BadRequestException('流程实例缺少流程图数据');
        const currentNodeId = instance.currentNodeId;
        const nodes = graphData.nodes || [];
        const currentNode = nodes.find(n => n.id === currentNodeId);

        // 🌟 核心兼容：如果当前挂起任务是 AI 智能体 (人机协同特批挂起)，无缝直通 resumeAiApproval 恢复流程
        if (currentNode && currentNode.type === 'ai-agent') {
            const userNameObj = await this.internalusersService.findOne(userId);
            return await this.resumeAiApproval(
                id,
                { approved: status === '2', comment },
                { userId, userName: userNameObj?.name || '特批复核人' },
            );
        }

        const validationErrors = this.validateWorkflow(graphData);
        if (validationErrors.length > 0) {
            console.error('❌ 流程图验证失败：', validationErrors);
            throw new BadRequestException('流程图设计不完整：' + validationErrors.join('; '));
        }

        // 查询审批人姓名
        const userObj = await this.internalusersService.findOne(userId);
        const currentUserName = userObj?.name || (myApproverItem ? myApproverItem.userName : `用户${userId}`);

        // 记录审批历史
        instance.approvalHistory.push({
            nodeId: currentNodeId,
            approverId: userId,
            userName: currentUserName,
            status, // 2=通过, 3=拒绝
            comment: comment || '',
            approvedAt: this.formatDate(new Date()),
        });

        if (status == '3') {
            // 拒绝：无论会签还是或签，只要有人驳回，整张单据立刻终止驳回
            if (myApproverItem) {
                myApproverItem.status = 'rejected';
                myApproverItem.comment = comment || '';
                myApproverItem.operateTime = this.formatDate(new Date());
            }
            instance.status = '3';
            instance.currentNodeId = null;
            instance.currentApproverId = null;
            instance.currentApprovers = null;
        } else if (status == '2') {
            // 同意
            if (myApproverItem) {
                myApproverItem.status = 'approved';
                myApproverItem.comment = comment || '';
                myApproverItem.operateTime = this.formatDate(new Date());
            }

            const mode = instance.approvalMode || 'or';
            let shouldAdvance = false;

            if (mode === 'or' || currentApprovers.length <= 1) {
                // 🌟 或签 / 抢办模式：只要一人同意，立即推进到下游
                shouldAdvance = true;
            } else if (mode === 'and') {
                // 🌟 会签模式：必须所有人全数通过！
                const allApproved = currentApprovers.every(item => item.status === 'approved');
                if (allApproved) {
                    shouldAdvance = true;
                } else {
                    // 仍有其他人未完成审批：保留在当前节点，等待其他会签人审批
                    shouldAdvance = false;
                    const nextPending = currentApprovers.find(item => item.status === 'pending');
                    if (nextPending) {
                        instance.currentApproverId = nextPending.userId;
                    }
                    instance.currentApprovers = [...currentApprovers];
                    instance.approvalHistory = [...instance.approvalHistory];
                    await this.instanceRepo.save(instance);
                    console.log(`🤝 [流程引擎] 实例 #${id} 为会签节点，当前由 ${currentUserName} 审批通过，等待其他会签人继续审批...`);
                    return { message: '会签已提交，等待其他会签人审批', isCompleted: false };
                }
            }

            if (shouldAdvance) {
                // 查找下一个审批节点
                try {
                    const stepResult = await this.traverseToNextApprovalNode(graphData, currentNodeId, instance.formData, instance.approvalHistory, instance.id);
                    console.log('找到下一个流转步骤:', stepResult);

                    this.applyStepResultToInstance(instance, stepResult, nodes);
                    if (stepResult.isCompleted) {
                        console.log(`流程结束，状态: ${stepResult.status === '2' ? '通过' : '驳回'}`);
                    }
                } catch (error: any) {
                    console.error('审批流转过程中发生错误：', error.message);
                    throw new BadRequestException(`审批流程异常：${error.message}`);
                }
            }
        } else {
            throw new BadRequestException('无效的审批状态');
        }

        instance.currentApprovers = instance.currentApprovers ? [...instance.currentApprovers] : null;
        instance.approvalHistory = [...instance.approvalHistory];
        const saved = await this.instanceRepo.save(instance);

        if (status == '3') {
            await this.dispatchInstanceNotifications(
                saved,
                { isCompleted: true, status: '3', currentNodeId: null, currentApproverId: null },
                { actorName: currentUserName, comment },
            );
        } else if (status == '2') {
            await this.dispatchInstanceNotifications(
                saved,
                {
                    isCompleted: saved.status === '2' || saved.status === '3',
                    status: (saved.status as '1' | '2' | '3') || '1',
                    currentNodeId: saved.currentNodeId,
                    currentApproverId: saved.currentApproverId,
                    currentApprovers: saved.currentApprovers || undefined,
                    approvalMode: saved.approvalMode,
                },
                { actorName: currentUserName },
            );
        }
        return saved;
    }
    // 辅助函数：查找并执行下一个流转节点，支持多 AI 智能体串联审查、条件分支与人工审批
    private async traverseToNextApprovalNode(
        graphData: any,
        currentId: string,
        formData: Record<string, any>,
        approvalHistory?: any[],
        instanceId?: number,
    ): Promise<FlowStepResult> {
        const edges = graphData.edges || [];
        const nodes = graphData.nodes || [];

        // 1. 从当前已完成节点 currentId 出发，查找其第一条出边
        const currentEdge = edges.find(edge => edge.sourceNodeId === currentId);
        if (!currentEdge) {
            return this.resolveEndEvent(null, formData); // 无后续节点，流程结束
        }

        const nextNode = nodes.find(node => node.id === currentEdge.targetNodeId);
        if (!nextNode) throw new BadRequestException('下一个节点不存在');

        // 2. 将下游目标节点交由统一节点执行器处理
        return await this.processTargetNode(graphData, nextNode, formData, approvalHistory, instanceId);
    }

    /**
     * 核心流程节点执行器：处理指定的目标节点（targetNode），根据节点类型分发执行逻辑
     * - rect (人工审批): 返回当前审批人信息，流程挂起等待人工审批 (isCompleted: false, status: '1')
     * - ai-agent (AI智能审查): 调用 Agent 执行审查，注入结果/报告/历史，并自动沿着出边推进到下游目标节点
     * - diamond (条件判断): 评估条件表达式，选取匹配的分支边，递归推进到分支目标节点
     * - end-node (结束节点): 委托终态裁决器 resolveEndEvent 依据 BPMN 结束事件属性与审计事实输出终态
     */
    private async processTargetNode(
        graphData: any,
        targetNode: any,
        formData: Record<string, any>,
        approvalHistory?: any[],
        instanceId?: number,
    ): Promise<FlowStepResult> {
        const edges = graphData.edges || [];
        const nodes = graphData.nodes || [];

        if (!targetNode) {
            return this.resolveEndEvent(null, formData);
        }

        if (targetNode.type === 'rect') {
            const rectRule = extractApproverRuleFromNode(targetNode);
            const applicantId = Number(formData?.applicantId || formData?.userId || 0);

            let resolvedUsers: Array<{ id: number; name: string }> = [];
            if (this.approverResolver) {
                const resolved = await this.approverResolver.resolveNodeApprovers(targetNode, {
                    applicantId,
                    formData: formData || {},
                });
                if (resolved.skipped) {
                    approvalHistory?.push({
                        nodeId: targetNode.id,
                        title: targetNode.text?.value || '审批节点',
                        userName: '流程引擎',
                        status: '2',
                        comment: resolved.skipReason || '未匹配到审批人，节点自动跳过',
                        approvedAt: this.formatDate(new Date()),
                    });
                    return await this.traverseToNextApprovalNode(
                        graphData,
                        targetNode.id,
                        formData,
                        approvalHistory,
                        instanceId,
                    );
                }
                resolvedUsers = resolved.users;
            } else {
                resolvedUsers = await Promise.all(
                    rectRule.assignees.map(async uid => {
                        const u = await this.internalusersService.findUserSimple(uid);
                        return { id: uid, name: u?.name || `用户${uid}` };
                    }),
                );
            }

            if (resolvedUsers.length === 0) {
                throw new BadRequestException(
                    `审批节点【${targetNode.text?.value || targetNode.id}】未匹配到有效审批人，请检查组织负责人/角色或兜底人配置`,
                );
            }

            const approvalMode = rectRule.approvalMode || 'or';
            const approversInfo = resolvedUsers.map(u => ({
                userId: u.id,
                userName: u.name || `用户${u.id}`,
                status: 'pending', // 待审批
            }));

            // 直接返回当前审批节点，流程挂起等待人工审批
            return {
                isCompleted: false,
                status: '1',
                currentNodeId: targetNode.id,
                currentApproverId: resolvedUsers[0].id, // 首位审批人作为主待办兼容
                currentApprovers: approversInfo,
                approvalMode,
            };
        } else if (targetNode.type === 'ai-agent') {
            console.log('🤖 [流程引擎] 流转至通用 AI 智能体审查节点:', targetNode.id, targetNode.text?.value);
            // 🌟 深度递归穿透提取表单附件（支持主表单多附件、单框多文件、以及子表单多行明细中的全量发票附件）
            const attachmentFiles = extractAllAttachmentFiles(formData);
            console.log(`📎 [流程引擎] 从表单深度提取到 ${attachmentFiles.length} 个附件文件:`, attachmentFiles.map(f => f.name || f.fileName || f.filePath || f.url));

            const agentRole = targetNode.properties?.agentRole || 'finance:invoice_audit';
            const riskThreshold = Number(targetNode.properties?.riskThreshold) || 80;

            // 尝试解析申请人所属法人公司信息（若表单未携带）
            await this.resolveApplicantCompanyInfo(formData);

            // 读取节点显式绑定的申报金额字段 (如 bxje)
            const amountField = targetNode.properties?.amountField;
            console.log('🤖 [流程引擎] 读取节点关联字段:', amountField, '值:', formData[amountField]);

            const declaredAmount = Number(formData[amountField] || 0);

            let auditResult: any = null;
            try {
                auditResult = await this.agentFlowService.executeAgentAudit(agentRole, {
                    instanceId: instanceId || 0,
                    formData,
                    files: attachmentFiles,
                    riskThreshold,
                    context: {
                        declaredAmount,
                    },
                });
            } catch (err) {
                console.error(`AI 审查 [${agentRole}] 执行异常，记录错误并降级:`, err);
                auditResult = {
                    complianceScore: 60,
                    pass: false,
                    summary: `AI 审查 [${agentRole}] 执行异常，转入人工复核`,
                    anomalyList: [{ type: 'other', severity: 'high', description: `AI执行失败: ${err.message}` }],
                    details: { fileCount: attachmentFiles.length, reasonCheck: '待人工复核', riskLevel: 'HIGH' },
                };
            }

            // 将 AI 审查结果注入 formData：
            // 1. 全局合规通过状态：采用【多智能体一票否决制】(任何一个 Agent 判定不合规，全局 ai_pass 立即锁定为 false)
            if (formData.ai_pass === undefined) {
                formData.ai_pass = auditResult.pass;
            } else {
                formData.ai_pass = Boolean(formData.ai_pass && auditResult.pass);
            }

            // 2. 全局合规得分：采用【木桶短板原则】(取所有经过 Agent 的最低分作为整单综合风控分)
            if (formData.complianceScore === undefined) {
                formData.complianceScore = auditResult.complianceScore;
            } else {
                formData.complianceScore = Math.min(Number(formData.complianceScore), Number(auditResult.complianceScore));
            }

            // 3. 角色专有字段（便于多 Agent 串行精细化条件: condition: "finance_invoice_audit_score >= 80"）
            const safeRoleKey = agentRole.replace(/[:\-]/g, '_');
            formData[`${safeRoleKey}_score`] = auditResult.complianceScore;
            formData[`${safeRoleKey}_pass`] = auditResult.pass;

            // 4. 节点专属字段（便于针对特定节点条件: condition: "node_xxx_score >= 80"）
            const safeNodeKey = String(targetNode.id).replace(/[:\-]/g, '_');
            formData[`${safeNodeKey}_score`] = auditResult.complianceScore;

            // 🌟 6. 将【AI 真实说的话】(结构化总结、原因、建议及原始报文) 进行防覆盖聚合
            const realSpeech = auditResult.aiRealSpeech || {
                summary: auditResult.summary,
                reasonCheck: auditResult.details?.reasonCheck,
                suggestions: auditResult.suggestions,
                rawOutput: auditResult.rawModelResponse,
            };

            // 多 Agent 报告集合存储 (每个 Agent 保留自己独立的报告)
            if (!formData.aiAuditReports) {
                formData.aiAuditReports = {};
            }
            formData.aiAuditReports[agentRole] = {
                role: agentRole,
                roleName: targetNode.properties?.agentRoleName || this.agentFlowService.getAgentRoleName(agentRole),
                score: auditResult.complianceScore,
                pass: auditResult.pass,
                summary: auditResult.summary,
                aiRealSpeech: realSpeech,
                auditResult,
            };

            // 全局 aiRealSpeech 防覆盖规则：
            // - 若当前 Agent 判定不通过 (pass === false)，驳回具有致命性，优先作为驳回审批理由；
            // - 若都通过，保留当前或拼接说明
            if (!formData.aiRealSpeech) {
                formData.aiRealSpeech = realSpeech;
            } else if (!auditResult.pass) {
                if (formData.aiRealSpeech.summary && !formData.aiRealSpeech.summary.includes(realSpeech.summary)) {
                    formData.aiRealSpeech = {
                        ...realSpeech,
                        summary: `${formData.aiRealSpeech.summary}；${realSpeech.summary}`,
                    };
                } else {
                    formData.aiRealSpeech = realSpeech;
                }
            }

            if (auditResult.isSuspended) {
                const hitlRule = extractApproverRuleFromNode(targetNode);
                const applicantId = Number(formData?.applicantId || formData?.userId || 0);
                let resolvedSpecialUsers: Array<{ id: number; name: string }> = [];

                if (this.approverResolver) {
                    const resolved = await this.approverResolver.resolveNodeApprovers(targetNode, {
                        applicantId,
                        formData: formData || {},
                    });
                    resolvedSpecialUsers = resolved.users;
                } else if (hitlRule.assignees.length > 0) {
                    resolvedSpecialUsers = await Promise.all(
                        hitlRule.assignees.map(async uid => {
                            const u = await this.internalusersService.findUserSimple(uid);
                            return { id: uid, name: u?.name || `用户${uid}` };
                        }),
                    );
                }

                if (resolvedSpecialUsers.length === 0) {
                    throw new BadRequestException(
                        `AI审查节点【${targetNode.text?.value || targetNode.id}】未匹配到有效人机协同特批人(HITL)`,
                    );
                }

                const specialApproverId = resolvedSpecialUsers[0].id;
                const specialApproversInfo = resolvedSpecialUsers.map(u => ({
                    userId: u.id,
                    userName: u.name || `用户${u.id}`,
                    status: 'pending',
                }));
                console.log(
                    `⏸️ [流程引擎] AI节点 [${targetNode.text?.value || targetNode.id}] 触发人机协同挂起，等待特批人 [${resolvedSpecialUsers.map(u => `${u.name}(#${u.id})`).join(', ')}] 审批`,
                );

                formData._isSuspended = true;
                formData._suspendedNodeId = targetNode.id;
                formData._suspendedAgentRole = agentRole;
                formData._suspendedSuspendInfo = auditResult.suspendInfo;
                formData._resolvedSpecialApprovers = {
                    ...(formData._resolvedSpecialApprovers || {}),
                    [targetNode.id]: resolvedSpecialUsers,
                };

                if (approvalHistory) {
                    approvalHistory.push({
                        nodeId: targetNode.id,
                        title: targetNode.text?.value || 'AI智能初审',
                        type: 'ai-agent',
                        status: '1', // 1=待特批审批
                        userName: targetNode.properties?.agentRoleName || this.agentFlowService.getAgentRoleName(agentRole),
                        comment: auditResult.summary,
                        isSuspended: true,
                        suspendInfo: auditResult.suspendInfo,
                        aiRealSpeech: realSpeech,
                        auditResult: auditResult,
                        approvedAt: this.formatDate(new Date()),
                    });
                }

                // 挂起中断，不再向下递归，返回当前节点与特批人列表（多人支持或签抢办/会签）
                return {
                    isCompleted: false,
                    status: '1',
                    currentNodeId: targetNode.id,
                    currentApproverId: specialApproverId,
                    currentApprovers: specialApproversInfo,
                    approvalMode: hitlRule.approvalMode || 'or',
                    finishReason: auditResult.summary,
                };
            }

            // 记录到审批历史 (存储入 approval_instances 数据库表)
            if (approvalHistory) {
                approvalHistory.push({
                    nodeId: targetNode.id,
                    title: targetNode.text?.value || 'AI智能初审',
                    type: 'ai-agent',
                    status: auditResult.pass ? '2' : '3', // 2=通过，3=存疑
                    userName: targetNode.properties?.agentRoleName || this.agentFlowService.getAgentRoleName(agentRole),
                    comment: auditResult.summary,
                    // 🌟 核心：在数据库审批流水中独立显式存储 AI 真实说的话与原始输出
                    aiRealSpeech: realSpeech,
                    rawModelResponse: auditResult.rawModelResponse,
                    auditResult: auditResult,
                    approvedAt: this.formatDate(new Date()),
                });
            }

            // 🚨 核心风控：若 AI 判定不通过 (pass === false)，且未被挂起等待特批
            // 说明单据存在不可调和的重大违规（如买方抬头不符、重复报销、金额严重不符等），直接一票否决驳回结单！
            // 绝不允许继续流转到下游去判断小额免审！
            if (!auditResult.pass) {
                console.log(`🚫 [流程引11擎] AI节点 [${targetNode.text?.value || targetNode.id}] 审查未通过且不可特批，流程直接驳回完结`);
                return {
                    isCompleted: true,
                    status: '3',
                    currentNodeId: null,
                    currentApproverId: null,
                    finishReason: auditResult.summary || 'AI智能初审不合规，单据已驳回',
                };
            }

            // 继续查找该 AI 节点的后续节点
            const nextEdge = edges.find(edge => edge.sourceNodeId === targetNode.id);
            if (!nextEdge) {
                return this.resolveEndEvent(targetNode, formData);
            }
            const nextNode = nodes.find(node => node.id === nextEdge.targetNodeId);
            if (!nextNode) throw new BadRequestException('AI节点后续节点不存在');

            // 递归向下处理下一个目标节点（下一个可能是 diamond 条件分支，或者另一个 ai-agent，或者 rect 人工审批，或者 end-node 结束）
            return await this.processTargetNode(graphData, nextNode, formData, approvalHistory, instanceId);
        } else if (targetNode.type === 'diamond') {
            // 🌟 工业级排他网关（Exclusive Gateway）：使用统一多条件仲裁器
            const branchEdges = edges.filter(edge => edge.sourceNodeId === targetNode.id);
            if (branchEdges.length === 0) throw new BadRequestException('条件网关缺少出边');

            const branchEdge = this.resolveConditionBranchEdge(targetNode, branchEdges, formData);
            const branchTargetNode = nodes.find(n => n.id === branchEdge.targetNodeId);
            if (!branchTargetNode) throw new BadRequestException('分支目标节点不存在');

            // 分支选中的目标节点直接交由 processTargetNode 处理！
            // 无论是 rect 人工审批、ai-agent 智能体、还是另一个 diamond 条件节点，均能正确执行，绝不跳步！
            return await this.processTargetNode(graphData, branchTargetNode, formData, approvalHistory, instanceId);
        } else if (targetNode.type === 'end-node') {
            return this.resolveEndEvent(targetNode, formData);
        } else {
            throw new BadRequestException(`不支持的节点类型: ${targetNode.type}`);
        }
    }
    /**
     * 🌟 排他网关（Exclusive Gateway）分支仲裁器 (按出边 condition 顺序仲裁，命中即走；未命中走 isDefault 兜底)
     */
    private resolveConditionBranchEdge(diamondNode: any, outgoingEdges: any[], formData: Record<string, any>): any {
        const nodeName = diamondNode.text?.value || diamondNode.id;

        // 1. 依次评估非默认分支连线（按出边顺序，首个命中即走）
        for (const edge of outgoingEdges) {
            if (edge.properties?.isDefault) continue;
            const condition = edge.properties?.condition;
            if (condition && this.evaluateCondition(condition, formData)) {
                console.log(`🎯 [排他网关:${nodeName}] 命中分支【${edge.text?.value || edge.id}】(条件: ${condition})`);
                this.checkBranchAction(edge, formData);
                return edge;
            }
        }

        // 2. 前置条件全未命中，走默认兜底分支（Else）
        const defaultEdge = outgoingEdges.find(e => e.properties?.isDefault);
        if (defaultEdge) {
            console.log(`⚠️ [排他网关:${nodeName}] 前置分支均未命中，走默认兜底连线【${defaultEdge.text?.value || defaultEdge.id}】`);
            this.checkBranchAction(defaultEdge, formData);
            return defaultEdge;
        }

        throw new BadRequestException(
            `条件网关【${nodeName}】所有分支条件均未满足，且未配置默认兜底连线（请在一条出边上设置默认分支 isDefault）！`,
        );
    }

    /**
     * 连线分支动作执行器：严格基于结构化元数据（action / branchType）判定，无任何文本正则猜测
     */
    private checkBranchAction(edge: any, formData: Record<string, any>) {
        if (edge.properties?.action === 'reject' || edge.properties?.branchType === 'reject') {
            formData._isRejected = true;
            formData._rejectedReason = edge.properties?.remark || '分支连线配置为驳回流转';
        }
    }

    /**
     * 🌟 标准终态仲裁器：依据 BPMN 结束事件定义、连线动作属性与审计事实，输出严谨的终态决策
     */
    private resolveEndEvent(endNode: any, formData: Record<string, any>): FlowStepResult {
        // 1. 显式配置的结束节点终态 (BPMN End Event Type)
        const endStatus = endNode?.properties?.endStatus || (endNode?.properties?.endType === 'reject' ? '3' : endNode?.properties?.endType === 'pass' ? '2' : null);
        if (endStatus === '3') {
            return {
                isCompleted: true,
                status: '3',
                currentNodeId: null,
                currentApproverId: null,
                finishReason: endNode.properties?.remark || '流转至驳回结束事件，流程驳回完结',
            };
        }
        if (endStatus === '2') {
            return {
                isCompleted: true,
                status: '2',
                currentNodeId: null,
                currentApproverId: null,
                finishReason: endNode.properties?.remark || '流转至通过结束事件，流程通过完结',
            };
        }

        // 2. 检查前置分支连线显式配置的动作 (Branch Action: reject)
        if (formData._isRejected) {
            return {
                isCompleted: true,
                status: '3',
                currentNodeId: null,
                currentApproverId: null,
                finishReason: formData._rejectedReason || '网关分支触发驳回动作，流程驳回完结',
            };
        }

        // 3. 业务事实一致性门禁 (Fact-based Audit Gate):
        // 业务智能体给出了不合规审查结论 (pass === false)，且后续未经任何特批放行，自然到达普通结束事件判定为驳回
        if (formData.ai_pass === false) {
            return {
                isCompleted: true,
                status: '3',
                currentNodeId: null,
                currentApproverId: null,
                finishReason: formData.aiRealSpeech?.summary || '前置智能体合规审查未达标，流程驳回完结',
            };
        }

        // 4. 正常流转通过
        return {
            isCompleted: true,
            status: '2',
            currentNodeId: null,
            currentApproverId: null,
            finishReason: '所有节点审批通过，流程正常完结',
        };
    }

    /**
     * 辅助函数：根据表单申请人自动解析所属法人公司（仅当表单中尚未携带 _companyInfo 时）
     */
    private async resolveApplicantCompanyInfo(formData: Record<string, any>): Promise<void> {
        if (!formData || formData._companyInfo) return;
        try {
            const applicantId = Number(formData.userId || formData.applicantId);
            if (!applicantId) return;
            const user = await this.internalusersService.findOne(applicantId);
            if (user?.organid) {
                const orgService = (this.internalusersService as any).orgManagementService;
                if (orgService) {
                    const company = await orgService.findCompanyByOrgId(user.organid);
                    if (company) {
                        formData._companyInfo = {
                            companyName: company.legalEntityName || company.organame,
                            taxCode: company.taxCode,
                            organid: company.organid,
                        };
                    }
                }
            }
        } catch (e) {
            console.warn('⚠️ [流程引擎] 获取申请人所属公司主体异常:', e.message);
        }
    }

    // 辅助函数：评估条件表达式（纯白名单 AST/递归下降解析，彻底拔除 eval/new Function/this 隐患）
    private evaluateCondition(condition: string, formData: Record<string, any>): boolean {
        const result = SafeConditionEvaluator.evaluate(condition, formData || {});
        console.log(`🔍 [条件评估] 表达式 "${condition}" 评估结果: ${result}`);
        return result;
    }

    private validateWorkflow(graphData: any): string[] {
        const errors: string[] = [];
        const nodes = graphData.nodes || [];
        const edges = graphData.edges || [];

        const nodeIds = new Set(nodes.map(n => n.id));
        const hasOutgoing = new Set<string>();
        const outgoingCount = new Map<string, number>();

        // 标记所有有出边的节点并统计出边数量
        for (const edge of edges) {
            if (!nodeIds.has(edge.sourceNodeId)) {
                errors.push(`边 ${edge.id} 的源节点 ${edge.sourceNodeId} 不存在`);
            }
            if (!nodeIds.has(edge.targetNodeId)) {
                errors.push(`边 ${edge.id} 的目标节点 ${edge.targetNodeId} 不存在`);
            }
            hasOutgoing.add(edge.sourceNodeId);
            outgoingCount.set(edge.sourceNodeId, (outgoingCount.get(edge.sourceNodeId) || 0) + 1);
        }

        // 检查非结束节点（rect, ai-agent, start-node）是否有出边，且禁止非网关节点多出边分叉
        for (const node of nodes) {
            const nodeTitle = node?.text?.value || node.id;
            const outNum = outgoingCount.get(node.id) || 0;
            if ((node.type === 'rect' || node.type === 'ai-agent' || node.type === 'start-node') && !hasOutgoing.has(node.id)) {
                errors.push(`节点【${nodeTitle}】没有连接后续节点，请检查流程完整性`);
            }
            if ((node.type === 'rect' || node.type === 'ai-agent' || node.type === 'start-node') && outNum > 1) {
                errors.push(`普通节点【${nodeTitle}】仅允许 1 条出边（当前 ${outNum} 条），多分支条件判断必须经由“条件网关(diamond)”分流`);
            }
            if (node.type === 'end-node' && hasOutgoing.has(node.id)) {
                errors.push(`结束节点【${nodeTitle}】不能再连接后续节点`);
            }
        }

        // 🌟 校验条件网关（Diamond）节点：必须至少有 2 条出边
        for (const node of nodes) {
            if (node.type === 'diamond') {
                const diamondOutgoing = edges.filter((e: any) => e.sourceNodeId === node.id);
                if (diamondOutgoing.length < 2) {
                    errors.push(`条件网关【${node.text?.value || node.id}】必须至少连接 2 条分支连线（当前仅有 ${diamondOutgoing.length} 条）`);
                }
                // 检查是否配置了条件（出边或节点至少有一处配了条件）
                const hasEdgeCond = diamondOutgoing.some(e => e.properties?.condition || e.properties?.isDefault);
                const hasNodeCond = !!node.properties?.condition;
                if (!hasEdgeCond && !hasNodeCond) {
                    errors.push(`条件网关【${node.text?.value || node.id}】尚未配置任何条件表达式（请在出边或节点上配置）`);
                }
            }
        }

        // 🌟 节点人员配置强校验（统一支持指定成员、部门负责人、角色、表单字段及 HITL 特批人）
        for (const node of nodes) {
            if (node.type === 'rect' || node.type === 'ai-agent') {
                const errMsg = validateApproverRuleForNode(node);
                if (errMsg) {
                    errors.push(errMsg);
                }
            }
        }

        return errors;
    }

    /**
     * 将流程流转结果统一同步到审批实例（供发起、审批推进与特批恢复共用）
     */
    private applyStepResultToInstance(
        instance: ApprovalInstance,
        stepResult: FlowStepResult,
        nodes: any[] = [],
    ): void {
        instance.status = stepResult.status;
        instance.currentNodeId = stepResult.currentNodeId;
        instance.currentApproverId = stepResult.currentApproverId;
        instance.currentApprovers = stepResult.currentApprovers || null;
        instance.approvalMode = stepResult.approvalMode || 'or';

        if (stepResult.isCompleted) {
            const endNode = nodes.find((n: any) => n.type === 'end-node');
            instance.approvalHistory.push({
                nodeId: endNode?.id || 'end',
                title: '流程结束',
                userName: '流程引擎',
                status: stepResult.status,
                comment:
                    stepResult.finishReason ||
                    (stepResult.status === '2' ? '所有节点审批通过，流程完结' : '流程流转结束，予以驳回'),
                approvedAt: this.formatDate(new Date()),
            });
        }

        instance.formData = { ...(instance.formData || {}) };
        instance.approvalHistory = [...(instance.approvalHistory || [])];
    }

    /**
     * 审批流站内信与 SSE 实时推送统一调度器
     * - 待办态 (status === '1')：通知所有新生成的当前审批人 / HITL 特批人
     * - 终态 (status === '2' | '3')：通知流程发起人审批结果
     */
    private async dispatchInstanceNotifications(
        instance: ApprovalInstance,
        stepResult: FlowStepResult,
        extra?: { actorName?: string; comment?: string },
    ): Promise<void> {
        if (!this.notificationService || !instance) return;

        if (stepResult.status === '1') {
            const approverIds = Array.isArray(stepResult.currentApprovers) && stepResult.currentApprovers.length > 0
                ? stepResult.currentApprovers.map(a => Number(a.userId)).filter(id => id > 0)
                : stepResult.currentApproverId
                  ? [Number(stepResult.currentApproverId)]
                  : [];
            if (approverIds.length === 0) return;

            const isSuspended = Boolean(instance.formData?._isSuspended);
            const actorText = extra?.actorName ? `由「${extra.actorName}」审批流转至您，` : '';
            await this.notificationService.notifyUsers({
                userIds: approverIds,
                type: 'todo',
                title: isSuspended ? '待特批放行提醒' : '新待办审批提醒',
                content: `申请人「${instance.userName || '员工'}」的《${instance.title}》${actorText}请及时处理。`,
                bizType: 'workflow',
                bizId: instance.id,
                targetComponent: 'workbench/myAgent',
            });
            return;
        }

        if ((stepResult.status === '2' || stepResult.status === '3') && instance.applicantId) {
            const passed = stepResult.status === '2';
            const actorText = extra?.actorName ? `经「${extra.actorName}」` : '经流程引擎';
            const reasonSuffix =
                !passed && (extra?.comment || stepResult.finishReason)
                    ? `（原因：${extra?.comment || stepResult.finishReason}）`
                    : '';
            await this.notificationService.notifyUsers({
                userIds: [Number(instance.applicantId)],
                type: passed ? 'approved' : 'rejected',
                title: passed ? '审批通过通知' : '审批驳回通知',
                content: `您发起的《${instance.title}》${actorText}${passed ? '已审批通过' : '已被驳回'}${reasonSuffix}。`,
                bizType: 'workflow',
                bizId: instance.id,
                targetComponent: 'workbench/initiatedByMe',
            });
        }
    }

    // 格式化时间为 YYYY-MM-DD HH:mm:ss
    private formatDate(date: Date): string {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        const seconds = String(date.getSeconds()).padStart(2, '0');
        return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
    }

    // 格式化任意时间字符串为标准的本地 YYYY-MM-DD HH:mm:ss
    private formatDateString(dateStr?: string | null): string | null {
        if (!dateStr) return null;
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dateStr)) return dateStr;
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return dateStr;
        return this.formatDate(d);
    }

    /**
     * 🌟 人机协同 (HITL)：特批审核人唤醒挂起的 AI 智能体并驱动下游流转
     */
    async resumeAiApproval(instanceId: number, dto: { approved: boolean; comment?: string }, currentUser: any) {
        const instance = await this.instanceRepo.findOne({
            where: { id: instanceId },
            relations: ['workflow'],
        });

        if (!instance) {
            throw new BadRequestException('审批实例不存在');
        }

        // 校验权限：当前用户必须是特批复核人
        if (Number(instance.currentApproverId) !== Number(currentUser?.userId)) {
            throw new BadRequestException('无特批放行权限，只有当前指定的特批复核人才能操作');
        }

        const graphData = instance.graphSnapshot || instance.workflow?.graphData;
        if (!graphData) throw new BadRequestException('流程实例缺少流程图数据');
        const nodes = graphData.nodes || [];
        const edges = graphData.edges || [];
        const currentNode = nodes.find(n => n.id === instance.currentNodeId);

        if (!currentNode || currentNode.type !== 'ai-agent') {
            throw new BadRequestException('当前流程节点未处于 AI 挂起等待特批状态');
        }

        const agentRole = currentNode.properties?.agentRole;
        if (!agentRole) {
            throw new BadRequestException('AI节点未配置智能体角色 agentRole');
        }

        console.log(`▶️ [流程引擎] 用户 [${currentUser.userName || currentUser.userId}] 正在对实例 #${instanceId} 执行 AI 特批恢复 (决定: ${dto.approved ? '放行' : '驳回'})`);

        // 1. 调用 AgentFlowService 唤醒挂起的 LangGraph
        const resumedAuditResult = await this.agentFlowService.resumeAgentAudit(agentRole, {
            instanceId,
            approved: dto.approved,
            comment: dto.comment,
            approverId: currentUser.userId,
            approverName: currentUser.userName || '特批复核人',
            formData: instance.formData,
            files: instance.formData?.files || [],
            extraData: {
                formData: instance.formData,
                files: instance.formData?.files || [],
                savedBudgetResult: instance.formData?.aiAuditReports?.['finance:budget_control'],
            },
        });

        // 2. 记录特批审批历史
        const approvalActionText = dto.approved ? '同意特批放行' : '驳回特批申请';
        instance.approvalHistory = instance.approvalHistory || [];
        instance.approvalHistory.push({
            nodeId: currentNode.id,
            title: `${currentNode.text?.value || 'AI智能初审'} - 人工特批`,
            type: 'special-approval',
            approverId: Number(currentUser.userId),
            status: dto.approved ? '2' : '3',
            userName: currentUser.userName || '特批复核人',
            comment: dto.comment || approvalActionText,
            approvedAt: this.formatDate(new Date()),
            specialApproval: resumedAuditResult?.specialApproval,
        });

        // 🌟 同步将该 AI 节点的挂起历史记录置为已恢复处理，解除挂起标记与回写审计结果
        const previousSuspendedHistory = instance.approvalHistory.find(h => h.nodeId === currentNode.id && h.type === 'ai-agent');
        if (previousSuspendedHistory) {
            previousSuspendedHistory.status = dto.approved ? '2' : '3';
            previousSuspendedHistory.isSuspended = false;
            if (resumedAuditResult?.summary) {
                previousSuspendedHistory.comment = resumedAuditResult.summary;
            }
            if (resumedAuditResult) {
                previousSuspendedHistory.auditResult = resumedAuditResult;
                previousSuspendedHistory.specialApproval = resumedAuditResult.specialApproval;
            }
        }

        // 3. 更新 formData 状态与审计结果 (彻底清理挂起标记)
        if (!instance.formData) instance.formData = {};
        instance.formData._isSuspended = false;
        delete instance.formData._suspendedNodeId;
        delete instance.formData._suspendedSuspendInfo;
        delete instance.formData._suspendedAgentRole;
        instance.formData.ai_pass = Boolean(dto.approved);
        // 🌟 尊重客观打分：特批是行政放行决策，永远不篡改 AI 原始客观评分
        const originalScore = Number(resumedAuditResult?.complianceScore ?? instance.formData.complianceScore ?? 50);
        instance.formData.complianceScore = originalScore;

        if (resumedAuditResult) {
            resumedAuditResult.complianceScore = originalScore;
            (resumedAuditResult as any).score = originalScore;
        }

        // 同步更新 aiAuditReports
        if (instance.formData.aiAuditReports && instance.formData.aiAuditReports[agentRole]) {
            instance.formData.aiAuditReports[agentRole].pass = Boolean(dto.approved);
            instance.formData.aiAuditReports[agentRole].score = originalScore;
            instance.formData.aiAuditReports[agentRole].complianceScore = originalScore;
            instance.formData.aiAuditReports[agentRole].summary = resumedAuditResult?.summary || '';
            instance.formData.aiAuditReports[agentRole].specialApproval = resumedAuditResult?.specialApproval;
            if (resumedAuditResult) {
                instance.formData.aiAuditReports[agentRole].auditResult = resumedAuditResult;
            }
        }

        if (!dto.approved) {
            // 特批人直接驳回：单据终结，状态置为驳回 3
            instance.status = '3';
            instance.currentNodeId = null;
            instance.currentApproverId = null;
            instance.currentApprovers = null;
            console.log(`❌ [流程引擎] 实例 #${instanceId} 经特批人驳回，流程结束`);
            const savedReject = await this.instanceRepo.save(instance);
            await this.dispatchInstanceNotifications(
                savedReject,
                { isCompleted: true, status: '3', currentNodeId: null, currentApproverId: null },
                { actorName: currentUser.userName || '特批复核人', comment: dto.comment },
            );
            return savedReject;
        }

        // 4. 特批放行：沿着 AI 节点的出边自动向下继续推进后续节点！
        const nextEdge = edges.find(edge => edge.sourceNodeId === currentNode.id);
        if (!nextEdge) {
            // 无后续出边，流程直接完结并通过
            instance.status = '2';
            instance.currentNodeId = null;
            instance.currentApproverId = null;
            instance.currentApprovers = null;
            const endNode = nodes.find(n => n.type === 'end-node');
            instance.approvalHistory.push({
                nodeId: endNode?.id || 'end',
                title: '流程结束',
                userName: '流程引擎',
                status: '2',
                comment: '特批放行且无后续节点，流程通过结单',
                approvedAt: this.formatDate(new Date()),
            });
            console.log(`🎉 [流程引擎] 实例 #${instanceId} 特批放行且无后续节点，流程通过结单`);
            const savedPass = await this.instanceRepo.save(instance);
            await this.dispatchInstanceNotifications(
                savedPass,
                { isCompleted: true, status: '2', currentNodeId: null, currentApproverId: null },
                { actorName: currentUser.userName || '特批复核人' },
            );
            return savedPass;
        }

        const nextNode = nodes.find(node => node.id === nextEdge.targetNodeId);
        if (!nextNode) throw new BadRequestException('AI节点后续节点不存在');

        // 🚀 核心异步化改造（参考 startWorkflow 发起接口机制）：
        // 将单据先置为 status = '0' (后台处理中)，立即保存并返回，释放 HTTP 请求，杜绝大模型调用卡死！
        instance.status = '0';
        instance.currentNodeId = nextNode.id;
        instance.currentApproverId = null;
        instance.currentApprovers = null;
        instance.formData = { ...instance.formData };
        instance.approvalHistory = [...instance.approvalHistory];
        const savedInstance = await this.instanceRepo.save(instance);

        setImmediate(async () => {
            try {
                console.log(`🚀 [流程引擎] 实例 #${instanceId} 特批放行后，开始在后台异步推进下游智能体与审批节点...`);
                const stepResult = await this.processTargetNode(
                    graphData,
                    nextNode,
                    savedInstance.formData,
                    savedInstance.approvalHistory,
                    savedInstance.id,
                );

                this.applyStepResultToInstance(savedInstance, stepResult, nodes);
                if (await this.isInstanceWithdrawn(savedInstance.id)) {
                    this.logger.log(`实例 #${savedInstance.id} 在特批下游异步执行期间已被撤回，忽略覆盖保存与通知推送`);
                    return;
                }
                await this.instanceRepo.save(savedInstance);
                await this.dispatchInstanceNotifications(savedInstance, stepResult, {
                    actorName: currentUser.userName || '特批复核人',
                });
                console.log(`✅ [流程引擎] 实例 #${instanceId} 特批下游异步流转完成，当前状态: ${savedInstance.status} (${stepResult.isCompleted ? (savedInstance.status === '2' ? '自动通过完结' : '自动驳回完结') : `已流转至审批人 ID: ${savedInstance.currentApproverId}`})`);
            } catch (asyncErr: any) {
                if (await this.isInstanceWithdrawn(savedInstance.id)) return;
                console.error(`❌ [流程引擎] 实例 #${instanceId} 特批下游异步流转发生异常:`, asyncErr);
                savedInstance.status = '3';
                savedInstance.currentNodeId = null;
                savedInstance.currentApproverId = null;
                savedInstance.currentApprovers = null;
                savedInstance.approvalHistory.push({
                    nodeId: 'system_error',
                    title: '系统流转异常',
                    type: 'error',
                    userName: '系统告警',
                    comment: `特批下游异步流转异常: ${asyncErr.message}`,
                    approvedAt: this.formatDate(new Date()),
                });
                savedInstance.approvalHistory = [...savedInstance.approvalHistory];
                await this.instanceRepo.save(savedInstance);
            }
        });

        return savedInstance;
    }

    private extractFormFieldsForAi(schema: any): WorkflowFormFieldContext[] {
        const containerTypes = new Set(['grid', 'card', 'tabs', 'collapse', 'divider', 'subform', 'table']);
        const fields: WorkflowFormFieldContext[] = [];
        const traverse = (items: any) => {
            if (!Array.isArray(items)) return;
            for (const item of items) {
                if (!item || typeof item !== 'object') continue;
                const isContainer = containerTypes.has(String(item.type || ''));
                if (!isContainer && item.id) {
                    fields.push({
                        id: String(item.id),
                        label: String(item.props?.label || item.label || item.id),
                        type: item.type,
                        isOrgField: Boolean(
                            item.props?.defaultCurrentOrg || String(item.props?.apiUrl || '').includes('/orgManagement'),
                        ),
                        isUserField: Boolean(
                            item.props?.defaultCurrentUser || String(item.props?.apiUrl || '').includes('/internalusers'),
                        ),
                    });
                }
                if (item.slots && typeof item.slots === 'object') {
                    Object.values(item.slots).forEach(slotList => traverse(slotList));
                }
                if (Array.isArray(item.props?.columns)) {
                    item.props.columns.forEach((col: any) => traverse(col?.list));
                }
                if (Array.isArray(item.list)) {
                    traverse(item.list);
                }
            }
        };
        traverse(schema);
        return fields;
    }

    private async buildWorkflowAiContext(formId?: number | null): Promise<WorkflowAiContext> {
        let formName = '';
        let formFields: WorkflowFormFieldContext[] = [];
        if (formId && Number(formId) > 0) {
            const form = await this.formRepo.findOne({ where: { id: Number(formId) } });
            if (form) {
                formName = form.name || '';
                try {
                    const parsedSchema = typeof form.schema === 'string' ? JSON.parse(form.schema) : form.schema;
                    formFields = this.extractFormFieldsForAi(parsedSchema);
                } catch {
                    formFields = [];
                }
            }
        }

        let users: Array<{ id: number; name: string; username?: string }> = [];
        let roles: Array<{ id: number; name: string }> = [];
        let orgs: Array<{ organid: number; organame: string; hasLeader: boolean }> = [];

        if (this.dataSource) {
            try {
                const [uRows, rRows, oRows] = await Promise.all([
                    this.dataSource.getRepository(InternalUser).find({ select: ['id', 'name', 'username'], take: 60 }),
                    this.dataSource.getRepository(Role).find({ select: ['id', 'name'], take: 50 }),
                    this.dataSource.getRepository(OrgManagement).find({ select: ['organid', 'organame', 'leaderUserId'], take: 60 }),
                ]);
                users = (uRows as any[]).map(u => ({
                    id: Number(u.id),
                    name: String(u.name || u.username || `用户${u.id}`),
                    username: u.username,
                }));
                roles = (rRows as any[]).map(r => ({
                    id: Number(r.id),
                    name: String(r.name || ''),
                }));
                orgs = (oRows as any[]).map(o => ({
                    organid: Number(o.organid),
                    organame: String(o.organame || ''),
                    hasLeader: Boolean(o.leaderUserId),
                }));
            } catch (err: any) {
                this.logger.warn(`加载流程 AI 业务字典部分失败: ${err?.message || err}`);
            }
        }

        return { formId: formId ? Number(formId) : null, formName, formFields, users, roles, orgs };
    }

    /**
     * AI 一句话生成审批流程图（SSE 流式推送：think -> reset -> node* -> edge* -> done）
     */
    async generateWorkflowStream(
        dto: GenerateWorkflowDto,
        emit: (event: string, data: any) => void,
        isAborted?: () => boolean,
    ): Promise<void> {
        try {
            const hasExisting = Boolean(dto.currentGraph?.nodes?.length);
            emit('think', {
                type: 'think',
                step: 'context',
                message: dto.formId
                    ? '正在读取关联表单字段、系统角色、组织部门与可用 AI 智能体...'
                    : '正在加载系统角色、组织部门与可用 AI 智能体上下文...',
            });

            const ctx = await this.buildWorkflowAiContext(dto.formId);
            if (isAborted?.()) return;

            emit('think', {
                type: 'think',
                step: 'modeling',
                message: hasExisting
                    ? `已载入 ${ctx.roles.length} 个角色 / ${ctx.orgs.length} 个部门，开始流式推演增量调整方案...`
                    : `已载入 ${ctx.roles.length} 个角色 / ${ctx.orgs.length} 个部门 / ${ctx.users.length} 位成员，大模型开始流式输出...`,
            });

            const abortController = new AbortController();
            const abortCheckTimer = setInterval(() => {
                if (isAborted?.()) abortController.abort();
            }, 300);

            let streamedNodeCount = 0;
            let streamedEdgeCount = 0;

            let result;
            try {
                result = await generateWorkflowWithAi(
                    {
                        prompt: dto.prompt,
                        edgeType: dto.edgeType || 'bezier',
                        currentGraph: dto.currentGraph,
                        currentName: dto.currentName,
                    },
                    ctx,
                    graphData => this.validateWorkflow(graphData),
                    {
                        signal: abortController.signal,
                        onThink: (step, message) => {
                            if (!isAborted?.()) {
                                emit('think', { type: 'think', step, message });
                            }
                        },
                        onToken: (delta, accumulated) => {
                            if (!isAborted?.()) {
                                emit('token', {
                                    type: 'token',
                                    delta,
                                    length: accumulated.length,
                                });
                            }
                        },
                        onAttemptStart: (_attempt, meta) => {
                            if (isAborted?.()) return;
                            streamedNodeCount = 0;
                            streamedEdgeCount = 0;
                            emit('reset', {
                                type: 'reset',
                                name: meta?.name || '',
                                edgeType: dto.edgeType || 'bezier',
                                nodeCount: 0,
                                edgeCount: 0,
                            });
                        },
                        onStreamNode: (node, index) => {
                            if (isAborted?.()) return;
                            streamedNodeCount++;
                            emit('node', {
                                type: 'node',
                                index,
                                total: 0,
                                node,
                            });
                        },
                        onStreamEdge: (edge, index) => {
                            if (isAborted?.()) return;
                            streamedEdgeCount++;
                            emit('edge', {
                                type: 'edge',
                                index,
                                total: 0,
                                edge,
                            });
                        },
                    },
                );
            } finally {
                clearInterval(abortCheckTimer);
            }

            if (isAborted?.()) return;

            emit('think', {
                type: 'think',
                step: 'layout',
                message: `模型流式输出完毕，已完成 DAG 分层自动对齐与强校验（${result.orderedNodes.length} 节点 / ${result.orderedEdges.length} 连线）`,
            });

            // 兜底：若大模型未在流式阶段触发增量画布（如非流式降级路径），直接补齐画布节点与边
            if (streamedNodeCount === 0) {
                emit('reset', {
                    type: 'reset',
                    name: result.name,
                    description: result.description,
                    edgeType: result.edgeType,
                    nodeCount: result.orderedNodes.length,
                    edgeCount: result.orderedEdges.length,
                });
                for (let i = 0; i < result.orderedNodes.length; i++) {
                    if (isAborted?.()) return;
                    emit('node', { type: 'node', index: i, total: result.orderedNodes.length, node: result.orderedNodes[i] });
                }
                for (let i = 0; i < result.orderedEdges.length; i++) {
                    if (isAborted?.()) return;
                    emit('edge', { type: 'edge', index: i, total: result.orderedEdges.length, edge: result.orderedEdges[i] });
                }
            }

            if (isAborted?.()) return;

            emit('done', {
                type: 'done',
                name: result.name,
                description: result.description,
                edgeType: result.edgeType,
                graphData: result.graphData,
                validationPassed: true,
            });
        } catch (err: any) {
            if (!isAborted?.()) {
                emit('error', {
                    type: 'error',
                    message: err?.message || 'AI 生成流程图失败',
                });
            }
        }
    }

    /**
     * 对画布现有流程图执行一键 DAG 分层拓扑排版
     */
    autoLayoutWorkflow(graphData: { nodes?: any[]; edges?: any[] }, edgeType: 'bezier' | 'polyline' | 'line' = 'bezier') {
        const laidOut = layoutWorkflowGraph(graphData || {}, edgeType);
        return laidOut.graphData;
    }
}
