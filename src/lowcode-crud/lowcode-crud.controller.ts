import { BadRequestException, Body, Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { LowcodeCrudService, SseEventCallback } from './lowcode-crud.service';
import { getClientRulePresets } from './utils/field-rules.registry';
import { AuditLog } from '../audit-log/audit-log.decorator';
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

@Controller('lowcode-crud')
export class LowcodeCrudController {
    constructor(private readonly lowcodeCrudService: LowcodeCrudService) {}

    /**
     * 获取低代码统一内置格式校验规则预设（供表单设计器与 AI 工厂同步消费）
     */
    @Get('rule-presets')
    getRulePresets() {
        return getClientRulePresets();
    }

    /**
     * AI 一句话生成完整 CRUD IR（非流式）
     */
    @Post('generate')
    async generate(@Body() dto: GenerateCrudDto) {
        return await this.lowcodeCrudService.generateSchema(dto);
    }

    /**
     * AI 一句话生成完整 CRUD IR（SSE 流式 POST）
     */
    @Post('generate/stream')
    async generateStreamPost(@Body() dto: GenerateCrudDto, @Req() req: Request, @Res() res: Response) {
        await this.handleStream(dto, req, res);
    }

    /**
     * AI 一句话生成完整 CRUD IR（SSE 流式 GET）
     */
    @Get('generate/stream')
    async generateStreamGet(
        @Query('prompt') prompt: string,
        @Query('existingCode') existingCode: string,
        @Query('currentName') currentName: string,
        @Query('currentDescription') currentDescription: string,
        @Query('currentFieldsIr') currentFieldsIrRaw: string,
        @Req() req: Request,
        @Res() res: Response,
    ) {
        const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
        if (!cleanPrompt) {
            this.initSseHeaders(res);
            res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', message: '请输入业务模块描述 prompt' })}\n\n`);
            res.end();
            return;
        }
        let currentFieldsIr: any[] | undefined;
        if (typeof currentFieldsIrRaw === 'string' && currentFieldsIrRaw.trim()) {
            try {
                const parsed = JSON.parse(currentFieldsIrRaw);
                if (Array.isArray(parsed)) currentFieldsIr = parsed;
            } catch {
                // ignore malformed query JSON
            }
        }
        await this.handleStream(
            { prompt: cleanPrompt, existingCode, currentName, currentDescription, currentFieldsIr },
            req,
            res,
        );
    }

    /**
     * 保存/更新低代码页面定义
     */
    @AuditLog({ module: '低代码工厂', action: '保存低代码页面', bizLookup: 'crudPage' })
    @Post('savePage')
    async savePage(@Body() dto: SaveCrudPageDto, @Req() req: any) {
        return await this.lowcodeCrudService.savePage(dto, req?.user);
    }

    /**
     * 分页查询低代码页面列表
     */
    @Get('listPages')
    async listPages(@Query() query: QueryCrudPageDto) {
        return await this.lowcodeCrudService.listPages(query);
    }

    /**
     * 将表单设计器模型一键转化为低代码 CRUD 台账页面（幂等）
     */
    @AuditLog({
        module: '低代码工厂',
        action: '表单转低代码台账',
        targetIdKey: 'formDesignId',
        bizLookup: 'crudPage',
    })
    @Post('convertFromFormDesign')
    async convertFromFormDesign(@Body() dto: ConvertFormDesignDto, @Req() req: any) {
        return await this.lowcodeCrudService.convertFromFormDesign(dto, req?.user);
    }

    /**
     * 查询页面详情（支持 id 或 code）
     */
    @Get('getPageDetail')
    async getPageDetail(@Query('id') id?: string, @Query('code') code?: string) {
        let parsedId: number | undefined;
        if (id !== undefined && id !== '') {
            parsedId = Number(id);
            if (!Number.isInteger(parsedId) || parsedId <= 0) {
                throw new BadRequestException('参数 id 必须为正整数');
            }
        }
        return await this.lowcodeCrudService.getPageDetail(parsedId, code);
    }

    /**
     * 删除低代码页面及其运行态数据
     */
    @AuditLog({ module: '低代码工厂', action: '删除低代码页面', bizLookup: 'crudPage' })
    @Post('deletePage')
    async deletePage(@Body() dto: DeleteCrudPageDto, @Req() req: any) {
        return await this.lowcodeCrudService.deletePage(dto, req?.user);
    }

    /**
     * 查询低代码页面已发布的系统菜单详情
     */
    @Get('publishedMenu')
    async getPublishedMenu(@Query('code') code?: string) {
        return await this.lowcodeCrudService.getPublishedMenu(code);
    }

    /**
     * 为父级目录增量补充角色访问权限
     */
    @AuditLog({ module: '低代码工厂', action: '同步目录角色权限', targetIdKey: 'parentId' })
    @Post('publishedMenu/syncParentRoles')
    async syncParentMenuRoles(@Body('parentId') parentId: number, @Body('roleIds') roleIds: number[]) {
        return await this.lowcodeCrudService.syncParentMenuRoles(Number(parentId), roleIds);
    }

    /**
     * 一键发布低代码页面到系统菜单
     */
    @AuditLog({ module: '低代码工厂', action: '发布台账菜单', targetIdKey: 'pageCode', bizLookup: 'crudPage' })
    @Post('publishMenu')
    async publishMenu(@Body() dto: PublishMenuDto) {
        return await this.lowcodeCrudService.publishMenu(dto);
    }

    /**
     * 运行态数据分页列表（含白名单 JSON 安全检索 + 行级数据权限过滤）
     */
    @Post('records/list')
    async listRecords(@Body() dto: QueryRecordsDto, @Req() req: any) {
        return await this.lowcodeCrudService.listRecords(dto, req?.user);
    }

    /**
     * 运行态单条记录完整详情（按需查询，包含大文本与附件字段）
     */
    @Post('records/detail')
    async getRecordDetail(@Body() dto: RecordDetailDto, @Req() req: any) {
        return await this.lowcodeCrudService.getRecordDetail(dto, req?.user);
    }

    /**
     * 运行态新增记录
     */
    @AuditLog({ module: '低代码台账', action: '新增台账记录', bizLookup: 'crudPage' })
    @Post('records/create')
    async createRecord(@Body() dto: CreateRecordDto, @Req() req: any) {
        return await this.lowcodeCrudService.createRecord(dto, req?.user);
    }

    /**
     * 运行态更新记录
     */
    @AuditLog({ module: '低代码台账', action: '修改台账记录', bizLookup: 'crudPage' })
    @Post('records/update')
    async updateRecord(@Body() dto: UpdateRecordDto, @Req() req: any) {
        return await this.lowcodeCrudService.updateRecord(dto, req?.user);
    }

    /**
     * 运行态删除单条记录
     */
    @AuditLog({ module: '低代码台账', action: '删除台账记录', bizLookup: 'crudPage' })
    @Post('records/delete')
    async deleteRecord(@Body() dto: DeleteRecordDto, @Req() req: any) {
        return await this.lowcodeCrudService.deleteRecord(dto, req?.user);
    }

    /**
     * 运行态批量删除记录
     */
    @AuditLog({ module: '低代码台账', action: '批量删除台账记录', bizLookup: 'crudPage' })
    @Post('records/batch-delete')
    async batchDeleteRecords(@Body() dto: BatchDeleteRecordDto, @Req() req: any) {
        return await this.lowcodeCrudService.batchDeleteRecords(dto, req?.user);
    }

    /**
     * 基于运行态记录一键发起关联工作流审批
     */
    @AuditLog({ module: '低代码台账', action: '台账发起审批', bizLookup: 'crudPage' })
    @Post('records/startApproval')
    async startRecordApproval(@Body() dto: StartRecordApprovalDto, @Req() req: any) {
        return await this.lowcodeCrudService.startRecordApproval(dto, req?.user);
    }

    private initSseHeaders(res: Response) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
    }

    private async handleStream(dto: GenerateCrudDto, req: Request, res: Response) {
        this.initSseHeaders(res);
        let aborted = false;
        req.on('close', () => {
            aborted = true;
        });

        const emit: SseEventCallback = (eventName, payload) => {
            if (aborted || res.writableEnded) return;
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        };

        try {
            await this.lowcodeCrudService.generateSchemaStream(dto, emit, () => aborted);
        } finally {
            if (!res.writableEnded) {
                res.end();
            }
        }
    }
}
