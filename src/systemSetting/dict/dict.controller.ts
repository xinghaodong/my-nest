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

    @Post('type/create')
    async createType(@Body() dto: CreateDictTypeDto) {
        return await this.dictService.createType(dto);
    }

    @Post('type/update')
    async updateType(@Body() dto: UpdateDictTypeDto) {
        return await this.dictService.updateType(dto);
    }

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

    @Post('data/create')
    async createData(@Body() dto: CreateDictDataDto) {
        return await this.dictService.createData(dto);
    }

    @Post('data/update')
    async updateData(@Body() dto: UpdateDictDataDto) {
        return await this.dictService.updateData(dto);
    }

    @Post('data/delete')
    async deleteData(@Body('id') id: number) {
        const parsedId = Number(id);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
            throw new BadRequestException('参数 id 必须为正整数');
        }
        return await this.dictService.deleteData(parsedId);
    }
}
