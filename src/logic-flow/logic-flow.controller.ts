import { Controller, Get, Post, Body, Patch, Param, Delete, Query, BadRequestException, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { LogicFlowService } from './logic-flow.service';
import { CreateLogicFlowDto } from './dto/create-logic-flow.dto';
import { UpdateLogicFlowDto } from './dto/update-logic-flow.dto';
import { GenerateWorkflowDto } from './dto/generate-workflow.dto';
import { LogicFlow } from './entities/logic-flow.entity';
import { AuditLog } from '../audit-log/audit-log.decorator';

@Controller('logic-flow')
export class LogicFlowController {
    constructor(private readonly logicFlowService: LogicFlowService) {}

    @AuditLog({ module: '流程设计', action: '新增流程模板', bizLookup: 'logicFlow' })
    @Post('add')
    async create(@Body() createLogicFlowDto: CreateLogicFlowDto): Promise<LogicFlow> {
        return await this.logicFlowService.create(createLogicFlowDto);
    }

    @Get('find')
    findAll(@Query('page') page: number, @Query('pageSize') pageSize: number) {
        return this.logicFlowService.findAll(page, pageSize);
    }

    @Get('detail')
    findOne(@Query('id') id: string) {
        return this.logicFlowService.findOne(+id);
    }

    @AuditLog({ module: '流程设计', action: '修改流程模板', bizLookup: 'logicFlow' })
    @Post('update')
    update(@Body('id') id: number, @Body() createLogicFlowDto: CreateLogicFlowDto) {
        return this.logicFlowService.update(id, createLogicFlowDto);
    }

    @AuditLog({ module: '流程设计', action: '删除流程模板', bizLookup: 'logicFlow' })
    @Post('remove')
    remove(@Body('id') id: number) {
        return this.logicFlowService.remove(+id);
    }

    // 保存发起的审批流程
    @AuditLog({
        module: '流程审批',
        action: '发起审批流程',
        targetIdKey: 'instanceId',
        bizLookup: 'approvalInstance',
    })
    @Post('startWorkflow')
    startWorkflow(@Body() body: { formId: number; formData: Record<string, any>; userId?: number; workflowId?: number }) {
        const { formId, formData, userId, workflowId } = body;
        if (!formId || !formData) throw new BadRequestException('表单 ID 和数据不能为空');
        return this.logicFlowService.startWorkflow(formId, formData, userId, workflowId);
    }

    // 获取自己的审批列表(查看自己发起的流程记录)
    @Get('getMyInstances')
    getMyInstances(
        @Req() req: any,
        @Query('userId') userId: number,
        @Query('page') page: number,
        @Query('pageSize') pageSize: number,
        @Query('title') title?: string,
    ) {
        return this.logicFlowService.getMyInstances(Number(userId || req?.user?.userId), page, pageSize, title);
    }

    // 我的待办任务列表
    @Get('getMyTodoInstances')
    getMyTodoInstances(
        @Req() req: any,
        @Query('userId') userId: number,
        @Query('page') page: number,
        @Query('pageSize') pageSize: number,
        @Query('title') title?: string,
    ) {
        return this.logicFlowService.getMyTodoInstances(Number(userId || req?.user?.userId), page, pageSize, title);
    }

    // 首页实时业务驾驶舱个人统计与最近待办
    @Get('workbenchSummary')
    workbenchSummary(
        @Req() req: any,
        @Query('userId') userId?: number,
        @Query('limit') limit?: number,
    ) {
        return this.logicFlowService.getWorkbenchSummary(Number(req?.user?.userId || userId), Number(limit || 5));
    }

    // 我的已办历史列表
    @Get('getMyDoneInstances')
    getMyDoneInstances(
        @Req() req: any,
        @Query('userId') userId: number,
        @Query('page') page: number,
        @Query('pageSize') pageSize: number,
        @Query('title') title?: string,
    ) {
        return this.logicFlowService.getMyDoneInstances(Number(req?.user?.userId || userId), page, pageSize, title);
    }

    // 发起人主动撤回未完结流程
    @AuditLog({ module: '流程审批', action: '撤回审批流程', bizLookup: 'approvalInstance' })
    @Post('withdraw')
    withdraw(@Req() req: any, @Body() body: { id: number; reason?: string }) {
        if (!body?.id) throw new BadRequestException('审批实例 ID 不能为空');
        return this.logicFlowService.withdrawInstance(
            Number(body.id),
            { userId: Number(req?.user?.userId), userName: req?.user?.username },
            body.reason,
        );
    }

    // 发起人一键催办当前审批人
    @AuditLog({ module: '流程审批', action: '催办审批流程', bizLookup: 'approvalInstance' })
    @Post('urge')
    urge(@Req() req: any, @Body() body: { id: number; message?: string }) {
        if (!body?.id) throw new BadRequestException('审批实例 ID 不能为空');
        return this.logicFlowService.urgeInstance(
            Number(body.id),
            { userId: Number(req?.user?.userId), userName: req?.user?.username },
            body.message,
        );
    }

    // 处理审批
    /***
     * @param id: 审批实例 ID
     * @param userId: 审批人 ID
     * @param status: 审批状态
     * @param comment: 审批意见
     */
    @AuditLog({ module: '流程审批', action: '审批处理', bizLookup: 'approvalInstance' })
    @Post('approve')
    approve(@Body() body: { id: number; userId: number; status: string; comment?: string }) {
        console.log('approve', body);
        const { id, userId, status, comment } = body;
        return this.logicFlowService.approve(id, userId, status, comment);
    }

    /**
     * 查询审批历史审批记录
     * @param id: 审批实例 ID
     */
    @Get('getApprovalHistory')
    getApprovalHistory(@Query('id') id: string) {
        console.log('getApprovalHistory', id);
        return this.logicFlowService.getApprovalHistory(+id);
    }

    // 按表单 ID 查询其绑定的所有流程模板(放开一对一后,供发起审批时选择走哪条流程)
    @Get('findByFormId')
    findByFormId(@Query('formId') formId: number) {
        return this.logicFlowService.findByFormId(+formId);
    }

    /**
     * 🌟 人机协同 (HITL)：特批审核人唤醒挂起的 AI 智能体并推动下游流转
     */
    @AuditLog({
        module: '流程审批',
        action: 'AI挂起特批',
        targetIdKey: 'instanceId',
        bizLookup: 'approvalInstance',
    })
    @Post('resume-ai')
    resumeAi(@Body() body: { instanceId: number; userId: number; userName?: string; approved: boolean; comment?: string }) {
        const { instanceId, userId, userName, approved, comment } = body;
        if (!instanceId) throw new BadRequestException('审批实例 ID 不能为空');
        return this.logicFlowService.resumeAiApproval(
            instanceId,
            { approved: Boolean(approved), comment },
            { userId: Number(userId), userName },
        );
    }

    /**
     * ✨ AI 一句话生成审批流程图（SSE 流式推送 node / edge 到画布）
     */
    @Post('ai/generate/stream')
    async generateAiWorkflowStream(@Body() dto: GenerateWorkflowDto, @Req() req: Request, @Res() res: Response) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        let aborted = false;
        req.on('close', () => {
            aborted = true;
        });

        const emit = (eventName: string, payload: any) => {
            if (aborted || res.writableEnded) return;
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        };

        try {
            await this.logicFlowService.generateWorkflowStream(dto, emit, () => aborted);
        } finally {
            if (!res.writableEnded) {
                res.end();
            }
        }
    }

    /**
     * ✨ 一键 DAG 拓扑分层自动排版
     */
    @Post('ai/auto-layout')
    autoLayout(@Body() body: { graphData: { nodes?: any[]; edges?: any[] }; edgeType?: 'bezier' | 'polyline' | 'line' }) {
        return this.logicFlowService.autoLayoutWorkflow(body?.graphData || {}, body?.edgeType || 'bezier');
    }
}
