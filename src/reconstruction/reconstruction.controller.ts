import {
    Controller,
    Get,
    Post,
    Delete,
    Body,
    Param,
    Query,
    UploadedFile,
    UseInterceptors,
    BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ReconstructionService } from './reconstruction.service';
import { CreateTaskDto } from './dto/create-task.dto';
import { QueryTaskDto } from './dto/query-task.dto';
import { Public } from 'src/common/decorators/public.decorator';

@Controller('reconstruction')
export class ReconstructionController {
    constructor(private readonly reconstructionService: ReconstructionService) {}

    /**
     * 上传无人机航拍相片 ZIP 压缩包并创建三维重建任务
     */
    @Public()
    @Get('engine-options')
    async getEngineOptions(@Query('refresh') refresh?: string) {
        return this.reconstructionService.getEngineOptions(refresh === 'true' || refresh === '1');
    }

    @Public()
    @Post('upload-zip')
    @UseInterceptors(
        FileInterceptor('file', {
            limits: { fileSize: 1024 * 1024 * 1024 * 2 }, // 最大支持 2GB 压缩包
        }),
    )
    async uploadZip(
        @UploadedFile() file: Express.Multer.File,
        @Body() createTaskDto: CreateTaskDto,
    ) {
        if (!file) {
            throw new BadRequestException('请上传包含无人机航拍图片的 ZIP 压缩包 (字段名: file)');
        }
        return this.reconstructionService.createTaskFromZip(file, createTaskDto);
    }

    /**
     * 分页查询建模任务列表
     */
    @Public()
    @Get('list')
    async findAll(@Query() query: QueryTaskDto) {
        return this.reconstructionService.findAll(query);
    }

    /**
     * 获取指定任务详情与进度
     */
    @Public()
    @Get('detail/:id')
    async findOne(@Param('id') id: string) {
        return this.reconstructionService.findOne(id);
    }

    /**
     * 获取任务的实时计算日志
     */
    @Public()
    @Get('logs/:id')
    async getLogs(@Param('id') id: string, @Query('lines') lines?: number) {
        return this.reconstructionService.getTaskLogs(id, lines ? Number(lines) : 50);
    }

    /**
     * 获取任务的结构化中文质检报告数据
     */
    @Public()
    @Get('report/:id')
    async getReport(@Param('id') id: string) {
        return this.reconstructionService.getTaskReport(id);
    }

    /**
     * 手动或补齐生成离线 Quantized-Mesh 地形瓦片
     */
    @Public()
    @Post('terrain/:id/generate')
    async generateTerrain(
        @Param('id') id: string,
        @Query('force') force?: string,
        @Query('maxZoom') maxZoom?: string,
    ) {
        const parsedMaxZoom = maxZoom ? Number(maxZoom) : undefined;
        return this.reconstructionService.generateTerrainTilesByTaskId(
            id,
            force === 'true' || force === '1',
            Number.isFinite(parsedMaxZoom) ? parsedMaxZoom : undefined,
        );
    }

    /**
     * 鼠标悬停单点查询 DTM / DSM / 地物净高
     */
    @Public()
    @Get('dem-sample/:odmUuid')
    async sampleDem(
        @Param('odmUuid') odmUuid: string,
        @Query('lon') lon: string,
        @Query('lat') lat: string,
    ) {
        return this.reconstructionService.sampleDemElevation(odmUuid, Number(lon), Number(lat));
    }

    /**
     * 手动取消进行中的任务
     */
    @Public()
    @Post('cancel/:id')
    async cancel(@Param('id') id: string) {
        return this.reconstructionService.cancelTask(id);
    }

    /**
     * 删除任务与清理磁盘临时文件
     */
    @Public()
    @Delete(':id')
    async remove(@Param('id') id: string) {
        return this.reconstructionService.removeTask(id);
    }
}
