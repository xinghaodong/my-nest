import { Controller, Get, Post, Body, Query } from '@nestjs/common';
import { FormDesignService } from './form-design.service';
import { CreateFormDesignDto } from './dto/create-form-design.dto';
import { QueryFormDesignDto } from './dto/query-form-design.dto';
import { AuditLog } from '../audit-log/audit-log.decorator';

@Controller('form-design')
export class FormDesignController {
    constructor(private readonly formDesignService: FormDesignService) {}

    @AuditLog({ module: '动态表单', action: '新增表单模板', bizLookup: 'formDesign' })
    @Post('add')
    create(@Body() createFormDesignDto: CreateFormDesignDto) {
        return this.formDesignService.create(createFormDesignDto);
    }

    @Get('find')
    findAll(@Query() query: QueryFormDesignDto) {
        return this.formDesignService.findAll(query);
    }

    @Get('findAll')
    findAllNoPage(@Query('status') status?: string) {
        return this.formDesignService.findAllNoPage(status);
    }

    @Get('detail')
    findOne(@Query('id') id: number) {
        return this.formDesignService.findOne(+id);
    }

    @AuditLog({ module: '动态表单', action: '修改表单模板', bizLookup: 'formDesign' })
    @Post('update')
    update(@Body('id') id: number, @Body() updateDto: any) {
        return this.formDesignService.update(+id, updateDto);
    }

    @AuditLog({ module: '动态表单', action: '删除表单模板', bizLookup: 'formDesign' })
    @Post('remove')
    remove(@Body('id') id: number) {
        return this.formDesignService.remove(+id);
    }

    // 修改状态
    @AuditLog({ module: '动态表单', action: '切换表单状态', bizLookup: 'formDesign' })
    @Post('updateStatus')
    updateStatus(@Body('id') id: number, @Body('status') status: string) {
        return this.formDesignService.updateStatus(+id, status);
    }
}
