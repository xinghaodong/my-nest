import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Menu } from '../menus/entities/menu.entity';
import { InternalUser } from '../internalusers/entities/internaluser.entity';
import { CrudPage } from '../lowcode-crud/entities/crud-page.entity';
import { SysAuditLog } from './entities/audit-log.entity';
import { AuditLogController } from './audit-log.controller';
import { AuditLogService } from './audit-log.service';
import { AuditLogInterceptor } from './audit-log.interceptor';

@Module({
    imports: [TypeOrmModule.forFeature([SysAuditLog, Menu, InternalUser, CrudPage])],
    controllers: [AuditLogController],
    providers: [AuditLogService, AuditLogInterceptor],
    exports: [AuditLogService, AuditLogInterceptor],
})
export class AuditLogModule {}
