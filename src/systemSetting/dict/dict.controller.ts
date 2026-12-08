import { BadRequestException, Body, Controller, Get, Post, Query } from '@nestjs/common';
import { DictService } from './dict.service';
import {
    BatchDictTypesDto,
    CreateDictDataDto,
    CreateDictTypeDto,
    QueryDictDataDto,
    QueryDictTypeDto,
    UpdateDictDataDto,
    UpdateDictTypeDto,
} from './dto/dict.dto';
import { AuditLog } from '../../audit-log/audit-log.decorator';

@Controller('dict')
export class DictController {
    constructor(private readonly dictService: DictService) {}

    @Get('type/list')
    async listTypes(@Query() query: QueryDictTypeDto) {
        return await this.dictService.listTypes(query);
    }

    @Get('type/all')
    async listAllTypes() {
        return await this.dictService.listAllEnabledTypes();
    }

    @AuditLog({ module: '数据字典', action: '新增字典类型', bizLookup: 'dictType' })
    @Post('type/create')
    async createType(@Body() dto: CreateDictTypeDto) {
        return await this.dictService.createType(dto);
    }

    @AuditLog({ module: '数据字典', action: '修改字典类型', bizLookup: 'dictType' })
    @Post('type/update')
    async updateType(@Body() dto: UpdateDictTypeDto) {
        return await this.dictService.updateType(dto);
    }

    @AuditLog({ module: '数据字典', action: '删除字典类型', bizLookup: 'dictType' })
    @Post('type/delete')
    async deleteType(@Body('id') id: number) {
        const parsedId = Number(id);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
            throw new BadRequestException('参数 id 必须为正整数');
        }
        return await this.dictService.deleteType(parsedId);
    }

    @Get('data/list')
    async listData(@Query() query: QueryDictDataDto) {
        return await this.dictService.listData(query);
    }

    @Get('data/byType')
    async getDataByType(@Query('dictType') dictType: string) {
        return await this.dictService.getDataByType(dictType);
    }

    @Post('data/batchByTypes')
    async getBatchDataByTypes(@Body() dto: BatchDictTypesDto) {
        return await this.dictService.getBatchDataByTypes(dto.dictTypes);
    }

    @AuditLog({ module: '数据字典', action: '新增字典项', bizLookup: 'dictData' })
    @Post('data/create')
    async createData(@Body() dto: CreateDictDataDto) {
        return await this.dictService.createData(dto);
    }

    @AuditLog({ module: '数据字典', action: '修改字典项', bizLookup: 'dictData' })
    @Post('data/update')
    async updateData(@Body() dto: UpdateDictDataDto) {
        return await this.dictService.updateData(dto);
    }

    @AuditLog({ module: '数据字典', action: '删除字典项', bizLookup: 'dictData' })
    @Post('data/delete')
    async deleteData(@Body('id') id: number) {
        const parsedId = Number(id);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
            throw new BadRequestException('参数 id 必须为正整数');
        }
        return await this.dictService.deleteData(parsedId);
    }
}
