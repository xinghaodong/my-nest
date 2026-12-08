import { Controller, Get, Post, Body, Patch, Param, Delete, Query } from '@nestjs/common';
import { OrgManagementService } from './org-management.service';
import { CreateOrgManagementDto } from './dto/create-org-management.dto';
import { UpdateOrgManagementDto } from './dto/update-org-management.dto';
import { AuditLog } from '../../audit-log/audit-log.decorator';

@Controller('orgManagement')
export class OrgManagementController {
    constructor(private readonly orgManagementService: OrgManagementService) {}

    @AuditLog({ module: '组织架构', action: '新增组织部门', targetIdKey: 'organid', bizLookup: 'org' })
    @Post('add')
    create(@Body() createOrgManagementDto: CreateOrgManagementDto) {
        return this.orgManagementService.create(createOrgManagementDto);
    }

    // 修改
    @AuditLog({ module: '组织架构', action: '修改组织部门', targetIdKey: 'organid', bizLookup: 'org' })
    @Post('update')
    update(@Body('organid') organid: number, @Body() updateOrgManagementDto: UpdateOrgManagementDto) {
        return this.orgManagementService.update(organid, updateOrgManagementDto);
    }

    @Get()
    findAll() {
        return this.orgManagementService.findAll();
    }

    // 详情
    @Get('detail')
    findOneById(@Query('id') id: number) {
        return this.orgManagementService.findOneById(id);
    }

    // 删除
    @AuditLog({ module: '组织架构', action: '删除组织部门', bizLookup: 'org' })
    @Post('delete')
    remove(@Body('id') id: number) {
        return this.orgManagementService.remove(id);
    }
}
