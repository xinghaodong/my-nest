import { Controller, Get, Query, Req } from '@nestjs/common';
import { AuditLogService } from './audit-log.service';
import { QueryAuditLogDto } from './dto/query-audit-log.dto';

@Controller('audit-log')
export class AuditLogController {
    constructor(private readonly auditLogService: AuditLogService) {}

    @Get('list')
    findAll(@Query() query: QueryAuditLogDto, @Req() req: any) {
        return this.auditLogService.findPageLogs(query, req.user);
    }

    @Get('modules')
    getModules(@Req() req: any) {
        return this.auditLogService.getModuleOptions(req.user);
    }
}
