import {
    Controller,
    Get,
    Post,
    Delete,
    Body,
    Param,
    Query,
    UploadedFile,
    UploadedFiles,
    UseInterceptors,
    BadRequestException,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ReconstructionService } from './reconstruction.service';
import { CreateTaskDto } from './dto/create-task.dto';
import { QueryTaskDto } from './dto/query-task.dto';
import { Public } from 'src/common/decorators/public.decorator';

function createTempDiskStorage(subFolder: string) {
    return diskStorage({
        destination: (_req, _file, cb) => {
            const dir = path.resolve(process.cwd(), 'uploads', 'reconstruction', subFolder);
            fs.mkdirSync(dir, { recursive: true });
            cb(null, dir);
        },
        filename: (_req, file, cb) => {
            const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
            cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
        },
    });
}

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
            storage: createTempDiskStorage('tmp-multers'),
            limits: { fileSize: 50 * 1024 * 1024 * 1024 }, // 流式落盘支持 50GB 大包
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
     * 文件夹/多图直传：初始化草稿任务（支持断点续传）
     */
    @Public()
    @Post('draft/init')
    async initFolderDraft(@Body() createTaskDto: CreateTaskDto) {
        return this.reconstructionService.initFolderDraftTask(createTaskDto);
    }

    /**
     * 文件夹/多图直传：查询已落盘的相片清单，用于断点续传跳过已传文件
     */
    @Public()
    @Get('draft/:taskId/uploaded')
    async getDraftUploaded(@Param('taskId') taskId: string) {
        return this.reconstructionService.getFolderDraftUploaded(taskId);
    }

    /**
     * 文件夹/多图直传：分批流式接收航拍相片并保持相对子目录结构
     */
    @Public()
    @Post('draft/:taskId/batch')
    @UseInterceptors(
        FilesInterceptor('files', 30, {
            storage: createTempDiskStorage('tmp-multers'),
            limits: { fileSize: 100 * 1024 * 1024, files: 30 },
        }),
    )
    async uploadDraftBatch(
        @Param('taskId') taskId: string,
        @UploadedFiles() files: Express.Multer.File[],
        @Body('relativePaths') relativePaths?: string | string[],
    ) {
        if (!files || files.length === 0) {
            throw new BadRequestException('请至少上传一张航拍图片 (字段名: files)');
        }
        return this.reconstructionService.uploadFolderDraftBatch(taskId, files, relativePaths);
    }

    /**
     * 文件夹/多图直传：提交草稿任务并正式启动三维重建流水线
     */
    @Public()
    @Post('draft/:taskId/commit')
    async commitDraft(
        @Param('taskId') taskId: string,
        @Body() body?: Partial<CreateTaskDto>,
    ) {
        return this.reconstructionService.commitFolderDraftTask(taskId, body);
    }

    /**
     * 大 ZIP 分片上传：初始化或恢复既有分片断点会话
     */
    @Public()
    @Post('zip-chunk/init')
    async initZipChunk(@Body() body: any) {
        return this.reconstructionService.initZipChunkUpload(body);
    }

    /**
     * 大 ZIP 分片上传：查询已收到的分片下标列表
     */
    @Public()
    @Get('zip-chunk/:uploadId/status')
    async getZipChunkStatus(@Param('uploadId') uploadId: string) {
        return this.reconstructionService.getZipChunkStatus(uploadId);
    }

    /**
     * 大 ZIP 分片上传：接收单个切片并原子落盘
     */
    @Public()
    @Post('zip-chunk/:uploadId/chunk')
    @UseInterceptors(
        FileInterceptor('chunk', {
            storage: createTempDiskStorage('tmp-multers'),
            limits: { fileSize: 100 * 1024 * 1024 },
        }),
    )
    async uploadZipChunk(
        @Param('uploadId') uploadId: string,
        @UploadedFile() chunk: Express.Multer.File,
        @Body('chunkIndex') chunkIndex: string,
    ) {
        if (!chunk) {
            throw new BadRequestException('缺少分片文件 (字段名: chunk)');
        }
        return this.reconstructionService.saveZipChunkPart(uploadId, Number(chunkIndex), chunk);
    }

    /**
     * 大 ZIP 分片上传：校验分片齐全并在后台流式合并、解压并启动建模
     */
    @Public()
    @Post('zip-chunk/:uploadId/complete')
    async completeZipChunk(@Param('uploadId') uploadId: string) {
        return this.reconstructionService.completeZipChunkUpload(uploadId);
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
