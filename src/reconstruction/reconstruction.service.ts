import { Injectable, Logger, BadRequestException, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { ReconstructionTask, ReconstructionStatus } from './entities/reconstruction-task.entity';
import { CreateTaskDto } from './dto/create-task.dto';
import { QueryTaskDto } from './dto/query-task.dto';
import {
    BLOCKED_ODM_OPTION_NAMES,
    FALLBACK_RAW_NODEODM_OPTIONS,
    ODM_OPTION_GROUPS,
    OdmOptionGroupMeta,
    OdmOptionSchemaItem,
    RawNodeOdmOption,
    enrichNodeOdmOptions,
    validateAndNormalizeOdmOptions,
} from './odm-options.catalog';
import { SseService } from '../common/sse/sse.service';
import {
    checkDockerTerrainEnv,
    classifyDockerTerrainError,
    DockerTerrainPreflightResult,
    generateTerrainTilesForTask,
    sampleDemAtLonLat,
} from './terrain-tiles.helper';
import {
    cleanupStaleTmpUploads,
    collectUploadedImagesManifest,
    ensureSafeSubpath,
    extractZipStreaming,
    isAllowedAerialImage,
    mergeChunkFilesStreaming,
    safeMoveFile,
} from './upload-stream.helper';
import {
    archiveAndMergeSubmodelModels,
    findSubmodelModelDirs,
    repairArchivedSplitModelTilesetIfNeeded,
} from './tileset-merge.helper';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 归档白名单：仅保留对外预览与下载所需的精炼成果，中间产物一律不搬 */
const ARCHIVE_DIRS = [
    '3d_tiles',
    'odm_dem',
    'odm_orthophoto',
    'orthophoto_tiles',
    'dsm_tiles',
    'dtm_tiles',
    'terrain_tiles',
    'odm_georeferencing',
    'odm_report',
];
const ARCHIVE_FILES = ['task_output.txt', 'options.json', 'cameras.json', 'images.json', 'log.json', 'benchmark.txt'];
const ARCHIVE_GLB = path.join('odm_texturing', 'odm_textured_model_geo.glb');

@Injectable()
export class ReconstructionService implements OnModuleInit {
    private readonly logger = new Logger(ReconstructionService.name);
    private odmUrl: string;
    private odmDataDir: string;
    /** NodeODM 缓存之外的成果归档目录（静态托管根目录，不受引擎清理策略影响） */
    private modelsDir: string;
    private activePollers = new Map<string, NodeJS.Timeout>();
    private activeTerrainJobs = new Map<string, Promise<{ result: any; error: string | null }>>();
    private terrainErrors = new Map<string, string>();
    private engineOptionsCache: {
        fetchedAt: number;
        payload: {
            source: 'live' | 'fallback';
            dockerTerrain?: DockerTerrainPreflightResult;
            groups: OdmOptionGroupMeta[];
            options: OdmOptionSchemaItem[];
            blocked: string[];
        };
    } | null = null;

    constructor(
        @InjectRepository(ReconstructionTask)
        private readonly taskRepo: Repository<ReconstructionTask>,
        private readonly configService: ConfigService,
        @Optional()
        private readonly sseService?: SseService,
    ) {
        this.odmUrl = this.configService.get<string>('ODM_URL', 'http://127.0.0.1:3050');
        const configuredDir = this.configService.get<string>('ODM_DATA_DIR', 'uploads/odm_cache');
        this.odmDataDir = path.isAbsolute(configuredDir)
            ? configuredDir
            : path.resolve(process.cwd(), configuredDir);
        if (!fs.existsSync(this.odmDataDir)) {
            fs.mkdirSync(this.odmDataDir, { recursive: true });
        }
        const configuredModelsDir = this.configService.get<string>('MODELS_DIR', 'uploads/models');
        this.modelsDir = path.isAbsolute(configuredModelsDir)
            ? configuredModelsDir
            : path.resolve(process.cwd(), configuredModelsDir);
        if (!fs.existsSync(this.modelsDir)) {
            fs.mkdirSync(this.modelsDir, { recursive: true });
        }
    }

    /**
     * 通过统一 SSE 总线广播实景三维建模任务实时事件
     */
    notifyTaskEvent(type: 'task_created' | 'task_updated' | 'task_completed' | 'task_failed' | 'task_deleted', data: any) {
        try {
            this.sseService?.broadcast('reconstruction', { type, data });
        } catch (err: any) {
            this.logger.warn(`广播 SSE 事件异常: ${err?.message || err}`);
        }
    }

    async onModuleInit() {
        this.logger.log(`🔗 NodeODM 引擎地址: ${this.odmUrl}`);
        this.logger.log(`📁 NodeODM 引擎缓存目录: ${this.odmDataDir}`);
        this.logger.log(`📁 成果归档目录 (对外托管): ${this.modelsDir}`);
        this.logger.log('📡 实景三维事件已接入统一 SSE 总线 (/api/sse/stream, event: reconstruction)');
        try {
            const rootUploadDir = path.resolve(process.cwd(), 'uploads/reconstruction');
            const cleaned = cleanupStaleTmpUploads(rootUploadDir);
            if (cleaned > 0) {
                this.logger.log(`🧹 启动清理过期临时上传碎片目录: ${cleaned} 个`);
            }
        } catch {}
        // 修复历史归档分块任务缺失的根级 3D Tiles tileset.json（如从缓存抢救出的 submodels 目录）
        this.repairExistingSplitArchives();
        // 启动非阻塞环境自检（仅打日志告警，不影响远程 ODM 或历史成果预览）
        void this.probeRuntimeEnvironment();
        // 服务重启后，自动尝试恢复之前未完成任务的轮询监听
        this.resumeUnfinishedTasks();
    }

    /**
     * 启动时非阻塞探测 NodeODM 连通性与本地 Docker 地形切片环境
     */
    private async probeRuntimeEnvironment() {
        try {
            const odmRes = await fetch(`${this.odmUrl}/options`, {
                signal: AbortSignal.timeout(2500),
            });
            if (odmRes.ok) {
                this.logger.log(`✔ NodeODM 引擎在线 (${this.odmUrl})`);
            } else {
                this.logger.warn(`⚠️ NodeODM 引擎返回异常状态 (${odmRes.status})，新建三维重建任务可能受影响`);
            }
        } catch (err: any) {
            this.logger.warn(
                `⚠️ 启动自检未连接到 NodeODM 引擎 (${this.odmUrl}): ${err?.message || err}（若使用 Docker 部署请确认容器已启动）`,
            );
        }

        // const dockerEnv = await checkDockerTerrainEnv({ forceRefresh: true });
        // if (dockerEnv.ok) {
        //     this.logger.log(`✔ 本地地形切片 Docker 环境就绪 (镜像: ${dockerEnv.ctbImage})`);
        // } else {
        //     this.logger.warn(`⚠️ 启动自检本地地形切片不可用: ${dockerEnv.reason}`);
        // }
    }

    /**
     * 获取 NodeODM 引擎参数定义（带中文说明、分组、安全白名单及实时环境探测状态）
     */
    async getEngineOptions(forceRefresh = false): Promise<{
        source: 'live' | 'fallback';
        dockerTerrain?: DockerTerrainPreflightResult;
        groups: OdmOptionGroupMeta[];
        options: OdmOptionSchemaItem[];
        blocked: string[];
    }> {
        const now = Date.now();
        if (!forceRefresh && this.engineOptionsCache && now - this.engineOptionsCache.fetchedAt < 5 * 60 * 1000) {
            const dockerTerrain = await checkDockerTerrainEnv({ forceRefresh: false });
            return {
                ...this.engineOptionsCache.payload,
                dockerTerrain,
            };
        }

        let rawOptions: RawNodeOdmOption[] | null = null;
        let source: 'live' | 'fallback' = 'live';

        const [odmOutcome, dockerTerrain] = await Promise.all([
            (async () => {
                try {
                    const res = await fetch(`${this.odmUrl}/options`, {
                        signal: AbortSignal.timeout(2500),
                    });
                    if (res.ok) {
                        const json = await res.json();
                        if (Array.isArray(json) && json.length > 0) {
                            return json as RawNodeOdmOption[];
                        }
                    }
                } catch (err: any) {
                    this.logger.warn(`拉取 NodeODM /options 失败，回退内置元数据: ${err?.message || err}`);
                }
                return null;
            })(),
            checkDockerTerrainEnv({ forceRefresh }),
        ]);

        rawOptions = odmOutcome;
        if (!rawOptions) {
            rawOptions = FALLBACK_RAW_NODEODM_OPTIONS;
            source = 'fallback';
        }

        const payload = {
            source,
            dockerTerrain,
            groups: ODM_OPTION_GROUPS,
            options: enrichNodeOdmOptions(rawOptions),
            blocked: Array.from(BLOCKED_ODM_OPTION_NAMES),
        };

        if (source === 'live') {
            this.engineOptionsCache = { fetchedAt: now, payload };
        }
        return payload;
    }

    private async createAndPersistTaskRecord(
        dto: Partial<CreateTaskDto>,
        fallbackName: string,
        initialStatus: ReconstructionStatus,
        initialStage: string,
        extraOptions: Record<string, any> = {},
    ): Promise<ReconstructionTask> {
        const engineMeta = await this.getEngineOptions();
        const odmOptions = validateAndNormalizeOdmOptions(dto.odmOptions, engineMeta.options);
        const taskName = dto.name || fallbackName || `航拍三维建模_${Date.now()}`;

        const task = this.taskRepo.create({
            name: taskName,
            flightId: dto.flightId,
            engineMode: dto.engineMode || 'auto',
            status: initialStatus,
            progress: 0,
            stage: initialStage,
            options: {
                quality: (odmOptions['feature-quality'] as string) || dto.quality || 'low',
                withDem: Boolean(odmOptions.dsm || odmOptions.dtm || dto.withDem),
                terrainMaxZoom: dto.terrainMaxZoom,
                odmOptions,
                ...extraOptions,
            },
        });
        return this.taskRepo.save(task);
    }

    /**
     * 接收上传的 ZIP 压缩包，创建并立即启动异步三维重建流水线（支持磁盘流式搬运，零大内存开销）
     */
    async createTaskFromZip(file: Express.Multer.File, dto: CreateTaskDto): Promise<ReconstructionTask> {
        if (!file) {
            throw new BadRequestException('请上传包含无人机航拍相片的 ZIP 压缩包');
        }

        let savedTask: ReconstructionTask;
        try {
            savedTask = await this.createAndPersistTaskRecord(
                dto,
                path.parse(file.originalname).name,
                ReconstructionStatus.PENDING,
                '等待流式解压相片',
                { _uploadMode: 'zip' },
            );

            const taskDir = path.resolve(process.cwd(), 'uploads/reconstruction', savedTask.id);
            const imagesDir = path.join(taskDir, 'images');
            fs.mkdirSync(imagesDir, { recursive: true });

            const zipPath = path.join(taskDir, 'package.zip');
            if (file.path) {
                await safeMoveFile(file.path, zipPath);
            } else if (file.buffer) {
                fs.writeFileSync(zipPath, file.buffer);
            } else {
                throw new BadRequestException('上传文件内容为空');
            }

            savedTask.zipPath = zipPath;
            savedTask.imagesDir = imagesDir;
            await this.taskRepo.save(savedTask);

            this.notifyTaskEvent('task_created', savedTask);

            this.executeReconstructionPipeline(savedTask.id).catch((err) => {
                this.logger.error(`❌ 任务 [${savedTask.id}] 流水线执行抛出异常: ${err.message}`, err.stack);
            });

            return savedTask;
        } catch (err) {
            if (file?.path) {
                try {
                    if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
                } catch {}
            }
            throw err;
        }
    }

    /**
     * 文件夹/多图直传：初始化草稿任务（支持分批上传与断点续传）
     */
    async initFolderDraftTask(dto: CreateTaskDto) {
        const savedTask = await this.createAndPersistTaskRecord(
            dto,
            `航拍目录建模_${Date.now()}`,
            ReconstructionStatus.PENDING,
            '等待上传相片 (支持断点续传)',
            { _uploadMode: 'folder', _uploadPending: true },
        );

        const taskDir = path.resolve(process.cwd(), 'uploads/reconstruction', savedTask.id);
        const imagesDir = path.join(taskDir, 'images');
        fs.mkdirSync(imagesDir, { recursive: true });

        savedTask.imagesDir = imagesDir;
        await this.taskRepo.save(savedTask);
        this.notifyTaskEvent('task_created', savedTask);

        return {
            task: savedTask,
            taskId: savedTask.id,
            imagesDir,
        };
    }

    /**
     * 文件夹/多图直传：查询已落盘的相片相对路径与大小（用于断点续传跳过）
     */
    async getFolderDraftUploaded(taskId: string) {
        const task = await this.findOne(taskId);
        const imagesDir = task.imagesDir || path.resolve(process.cwd(), 'uploads/reconstruction', taskId, 'images');
        fs.mkdirSync(imagesDir, { recursive: true });
        const uploadedFiles = collectUploadedImagesManifest(imagesDir);
        return {
            taskId: task.id,
            status: task.status,
            photoCount: uploadedFiles.length,
            uploadedFiles,
        };
    }

    /**
     * 文件夹/多图直传：接收一批航拍相片并原子落盘，保留子目录层级
     */
    async uploadFolderDraftBatch(
        taskId: string,
        files: Express.Multer.File[],
        rawRelativePaths?: string | string[],
    ) {
        const cleanupTemps = () => {
            for (const f of files || []) {
                if (f?.path) {
                    try {
                        if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
                    } catch {}
                }
            }
        };

        try {
            const task = await this.findOne(taskId);
            if (task.status !== ReconstructionStatus.PENDING || task.odmUuid) {
                throw new BadRequestException('当前任务已启动或已结束，无法继续追加相片');
            }

            const imagesDir = task.imagesDir || path.resolve(process.cwd(), 'uploads/reconstruction', taskId, 'images');
            fs.mkdirSync(imagesDir, { recursive: true });

            let parsedPaths: string[] = [];
            if (Array.isArray(rawRelativePaths)) {
                parsedPaths = rawRelativePaths.map(String);
            } else if (typeof rawRelativePaths === 'string' && rawRelativePaths.trim()) {
                try {
                    const maybeArr = JSON.parse(rawRelativePaths);
                    parsedPaths = Array.isArray(maybeArr) ? maybeArr.map(String) : [rawRelativePaths];
                } catch {
                    parsedPaths = [rawRelativePaths];
                }
            }

            let accepted = 0;
            let skipped = 0;

            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const relRaw = parsedPaths[i] || file.originalname || `image_${Date.now()}_${i}.jpg`;
                if (!isAllowedAerialImage(relRaw)) {
                    skipped += 1;
                    if (file.path && fs.existsSync(file.path)) {
                        try {
                            fs.unlinkSync(file.path);
                        } catch {}
                    }
                    continue;
                }

                const targetPath = ensureSafeSubpath(imagesDir, relRaw);
                if (!targetPath) {
                    throw new BadRequestException(`非法的相对文件路径: ${relRaw}`);
                }

                if (file.path) {
                    await safeMoveFile(file.path, targetPath);
                } else if (file.buffer) {
                    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                    fs.writeFileSync(targetPath, file.buffer);
                }
                accepted += 1;
            }

            if (task.stage === '等待上传相片 (支持断点续传)' && accepted > 0) {
                await this.taskRepo.update(taskId, { stage: '分批接收相片中 (支持断点续传)' });
                this.notifyTaskEvent('task_updated', {
                    id: taskId,
                    status: ReconstructionStatus.PENDING,
                    progress: 0,
                    stage: '分批接收相片中 (支持断点续传)',
                });
            }

            return { accepted, skipped };
        } finally {
            cleanupTemps();
        }
    }

    /**
     * 文件夹/多图直传：确认全部传完并正式触发三维重建流水线
     */
    async commitFolderDraftTask(taskId: string, body?: Partial<CreateTaskDto>) {
        const task = await this.findOne(taskId);
        if (task.status !== ReconstructionStatus.PENDING) {
            throw new BadRequestException('该任务已进入重建流程或已结束，无需重复提交');
        }

        const imagesDir = task.imagesDir || path.resolve(process.cwd(), 'uploads/reconstruction', taskId, 'images');
        const imagePaths = this.findImagesRecursively(imagesDir);
        if (imagePaths.length === 0) {
            throw new BadRequestException('尚未上传任何有效的 JPG/JPEG 航拍相片');
        }

        const nextOptions: Record<string, any> = {
            ...(task.options || {}),
            _uploadMode: 'folder',
            _uploadPending: false,
        };
        if (body && (body.odmOptions !== undefined || body.quality !== undefined || body.withDem !== undefined || body.terrainMaxZoom !== undefined)) {
            const engineMeta = await this.getEngineOptions();
            const normalizedOdm = body.odmOptions !== undefined
                ? validateAndNormalizeOdmOptions(body.odmOptions, engineMeta.options)
                : nextOptions.odmOptions;
            nextOptions.odmOptions = normalizedOdm;
            nextOptions.quality = (normalizedOdm?.['feature-quality'] as string) || body.quality || nextOptions.quality || 'low';
            nextOptions.withDem = Boolean(normalizedOdm?.dsm || normalizedOdm?.dtm || body.withDem);
            if (body.terrainMaxZoom !== undefined) {
                nextOptions.terrainMaxZoom = body.terrainMaxZoom;
            }
        }

        task.name = body?.name || task.name;
        task.flightId = body?.flightId !== undefined ? body.flightId : task.flightId;
        task.photoCount = imagePaths.length;
        task.imagesDir = imagesDir;
        task.options = nextOptions;
        task.stage = `已接收 ${imagePaths.length} 张相片，准备提交引擎...`;
        const savedTask = await this.taskRepo.save(task);

        this.notifyTaskEvent('task_updated', {
            id: savedTask.id,
            status: savedTask.status,
            progress: 5,
            photoCount: savedTask.photoCount,
            stage: savedTask.stage,
        });

        this.executeReconstructionPipeline(savedTask.id, { skipExtract: true }).catch((err) => {
            this.logger.error(`❌ 任务 [${savedTask.id}] 目录直传流水线执行异常: ${err.message}`, err.stack);
        });

        return savedTask;
    }

    private resolveZipChunkDir(rawUploadId: string): { uploadId: string; chunkDir: string; metaPath: string } {
        const clean = String(rawUploadId || '').trim();
        if (!/^[a-zA-Z0-9_-]{8,80}$/.test(clean)) {
            throw new BadRequestException('无效的分片会话 ID');
        }
        const chunksRoot = path.resolve(process.cwd(), 'uploads/reconstruction/chunks');
        const chunkDir = path.join(chunksRoot, clean);
        return {
            uploadId: clean,
            chunkDir,
            metaPath: path.join(chunkDir, 'meta.json'),
        };
    }

    private listUploadedChunkIndices(chunkDir: string): number[] {
        if (!fs.existsSync(chunkDir)) return [];
        const indices: number[] = [];
        for (const entry of fs.readdirSync(chunkDir)) {
            const match = /^(\d+)\.part$/.exec(entry);
            if (match) {
                try {
                    const stat = fs.statSync(path.join(chunkDir, entry));
                    if (stat.size > 0) indices.push(Number(match[1]));
                } catch {}
            }
        }
        return indices.sort((a, b) => a - b);
    }

    /**
     * 大 ZIP 分片上传：初始化或恢复既有断点会话
     */
    async initZipChunkUpload(body: any) {
        const fileName = String(body?.fileName || '').trim();
        const fileSize = Number(body?.fileSize);
        const totalChunks = Number(body?.totalChunks);
        const chunkSize = Number(body?.chunkSize || 10 * 1024 * 1024);
        if (!fileName || !Number.isFinite(fileSize) || fileSize <= 0 || !Number.isInteger(totalChunks) || totalChunks <= 0) {
            throw new BadRequestException('缺少有效的压缩包名称、大小或分片总数');
        }

        const fingerprint = String(body?.fileFingerprint || `${fileName}_${fileSize}`);
        const uploadId = crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 32);
        const { chunkDir, metaPath } = this.resolveZipChunkDir(uploadId);

        const engineMeta = await this.getEngineOptions();
        const normalizedOdm = validateAndNormalizeOdmOptions(body?.odmOptions, engineMeta.options);

        let resumed = false;
        if (fs.existsSync(metaPath)) {
            try {
                const existing = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
                if (
                    existing.fileName === fileName &&
                    Number(existing.fileSize) === fileSize &&
                    Number(existing.totalChunks) === totalChunks
                ) {
                    resumed = true;
                } else {
                    fs.rmSync(chunkDir, { recursive: true, force: true });
                }
            } catch {
                fs.rmSync(chunkDir, { recursive: true, force: true });
            }
        }

        fs.mkdirSync(chunkDir, { recursive: true });
        const metaPayload = {
            uploadId,
            fileName,
            fileSize,
            totalChunks,
            chunkSize,
            dto: {
                name: body?.name || path.parse(fileName).name,
                flightId: body?.flightId,
                engineMode: body?.engineMode || 'auto',
                quality: (normalizedOdm['feature-quality'] as string) || body?.quality || 'low',
                withDem: Boolean(normalizedOdm.dsm || normalizedOdm.dtm || body?.withDem),
                terrainMaxZoom: body?.terrainMaxZoom ? Number(body.terrainMaxZoom) : undefined,
                odmOptions: normalizedOdm,
            },
            updatedAt: new Date().toISOString(),
        };
        fs.writeFileSync(metaPath, JSON.stringify(metaPayload, null, 2), 'utf-8');

        const uploadedChunks = this.listUploadedChunkIndices(chunkDir);
        return {
            uploadId,
            resumed,
            totalChunks,
            uploadedChunks,
        };
    }

    /**
     * 大 ZIP 分片上传：查询已上传分片列表
     */
    async getZipChunkStatus(rawUploadId: string) {
        const { uploadId, chunkDir, metaPath } = this.resolveZipChunkDir(rawUploadId);
        if (!fs.existsSync(metaPath)) {
            throw new NotFoundException(`分片上传会话不存在或已过期: ${uploadId}`);
        }
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        return {
            uploadId,
            totalChunks: meta.totalChunks,
            uploadedChunks: this.listUploadedChunkIndices(chunkDir),
        };
    }

    /**
     * 大 ZIP 分片上传：保存单个分片到磁盘
     */
    async saveZipChunkPart(rawUploadId: string, chunkIndex: number, file: Express.Multer.File) {
        try {
            const { uploadId, chunkDir, metaPath } = this.resolveZipChunkDir(rawUploadId);
            if (!fs.existsSync(metaPath)) {
                throw new NotFoundException(`分片上传会话不存在或已过期: ${uploadId}`);
            }
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
            if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= Number(meta.totalChunks)) {
                throw new BadRequestException(`分片编号超出范围: ${chunkIndex}`);
            }

            const partPath = path.join(chunkDir, `${chunkIndex}.part`);
            if (file.path) {
                await safeMoveFile(file.path, partPath);
            } else if (file.buffer) {
                fs.writeFileSync(partPath, file.buffer);
            } else {
                throw new BadRequestException('分片内容为空');
            }

            return { uploadId, chunkIndex, saved: true };
        } finally {
            if (file?.path) {
                try {
                    if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
                } catch {}
            }
        }
    }

    /**
     * 大 ZIP 分片上传：检验全部切片就绪并在后台流式合并、解压并启动建模
     */
    async completeZipChunkUpload(rawUploadId: string) {
        const { uploadId, chunkDir, metaPath } = this.resolveZipChunkDir(rawUploadId);
        if (!fs.existsSync(metaPath)) {
            throw new NotFoundException(`分片上传会话不存在或已过期: ${uploadId}`);
        }
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        const uploaded = new Set(this.listUploadedChunkIndices(chunkDir));
        if (uploaded.size < Number(meta.totalChunks)) {
            throw new BadRequestException(
                `压缩包分片尚不完整（已收 ${uploaded.size}/${meta.totalChunks} 片），请先续传缺失分片`,
            );
        }

        const dtoPayload: Partial<CreateTaskDto> = meta.dto || {};
        const savedTask = await this.createAndPersistTaskRecord(
            dtoPayload,
            path.parse(meta.fileName || 'package.zip').name,
            ReconstructionStatus.EXTRACTING,
            '正在流式合并分片压缩包...',
            { _uploadMode: 'zip-chunk' },
        );

        const taskDir = path.resolve(process.cwd(), 'uploads/reconstruction', savedTask.id);
        const imagesDir = path.join(taskDir, 'images');
        fs.mkdirSync(imagesDir, { recursive: true });
        const zipPath = path.join(taskDir, 'package.zip');

        savedTask.zipPath = zipPath;
        savedTask.imagesDir = imagesDir;
        savedTask.progress = 2;
        await this.taskRepo.save(savedTask);

        this.notifyTaskEvent('task_created', savedTask);

        void this.mergeChunksAndRunPipeline(savedTask.id, chunkDir, Number(meta.totalChunks), zipPath);
        return savedTask;
    }

    private async mergeChunksAndRunPipeline(
        taskId: string,
        chunkDir: string,
        totalChunks: number,
        destZipPath: string,
    ) {
        try {
            await this.updateTaskStatus(taskId, ReconstructionStatus.EXTRACTING, 3, `正在流式合并 ${totalChunks} 个分片...`);
            await mergeChunkFilesStreaming(chunkDir, totalChunks, destZipPath);
            try {
                fs.rmSync(chunkDir, { recursive: true, force: true });
            } catch {}
            this.logger.log(`✔ [${taskId}] 分片合并完毕 (${totalChunks} 片) -> ${destZipPath}`);
            await this.executeReconstructionPipeline(taskId, { skipExtract: false });
        } catch (err: any) {
            this.logger.error(`❌ [${taskId}] 分片合并阶段失败: ${err?.message || err}`);
            await this.taskRepo.update(taskId, {
                status: ReconstructionStatus.FAILED,
                errorMessage: err?.message || '分片合并失败',
                stage: '分片合并失败',
            });
            this.notifyTaskEvent('task_failed', {
                id: taskId,
                status: ReconstructionStatus.FAILED,
                errorMessage: err?.message || '分片合并失败',
                stage: '分片合并失败',
            });
        }
    }

    /**
     * 分批推送航拍图片至 NodeODM，单批限额 15 张且 <= 80MB，杜绝大数据集内存溢出
     */
    private async uploadImagesToNodeOdmInBatches(taskId: string, odmUuid: string, imagePaths: string[]) {
        const MAX_FILES_PER_BATCH = 15;
        const MAX_BYTES_PER_BATCH = 80 * 1024 * 1024;
        const batches: string[][] = [];
        let currentBatch: string[] = [];
        let currentBytes = 0;

        for (const imgPath of imagePaths) {
            let size = 0;
            try {
                size = fs.statSync(imgPath).size;
            } catch {}
            if (
                currentBatch.length > 0 &&
                (currentBatch.length >= MAX_FILES_PER_BATCH || currentBytes + size > MAX_BYTES_PER_BATCH)
            ) {
                batches.push(currentBatch);
                currentBatch = [];
                currentBytes = 0;
            }
            currentBatch.push(imgPath);
            currentBytes += size;
        }
        if (currentBatch.length > 0) {
            batches.push(currentBatch);
        }

        let uploadedCount = 0;
        const totalCount = imagePaths.length;

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            const batch = batches[bIdx];
            let lastErr: any = null;
            let sent = false;

            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    const uploadForm = new FormData();
                    for (const imgPath of batch) {
                        const buffer = fs.readFileSync(imgPath);
                        const filename = path.basename(imgPath);
                        uploadForm.append('images', new Blob([buffer]), filename);
                    }
                    const uploadRes = await fetch(`${this.odmUrl}/task/new/upload/${odmUuid}`, {
                        method: 'POST',
                        body: uploadForm,
                        signal: AbortSignal.timeout(5 * 60 * 1000),
                    });
                    const uploadJson: any = await uploadRes.json().catch(() => ({}));
                    if (!uploadRes.ok || uploadJson.error) {
                        throw new Error(uploadJson.error || uploadRes.statusText || `HTTP ${uploadRes.status}`);
                    }
                    sent = true;
                    break;
                } catch (err: any) {
                    lastErr = err;
                    this.logger.warn(
                        `[${taskId}] 第 ${bIdx + 1}/${batches.length} 批相片推送 NodeODM 异常 (第 ${attempt}/3 次): ${err?.message || err}`,
                    );
                    if (attempt < 3) {
                        await new Promise((r) => setTimeout(r, attempt * 1500));
                    }
                }
            }

            if (!sent) {
                throw new Error(`分批上传图片到引擎失败: ${lastErr?.message || lastErr}`);
            }

            uploadedCount += batch.length;
            const pct = 11 + Math.round((uploadedCount / Math.max(totalCount, 1)) * 8);
            await this.updateTaskStatus(
                taskId,
                ReconstructionStatus.UPLOADING,
                Math.min(pct, 19),
                `正在分批推送相片至引擎 (${uploadedCount}/${totalCount})...`,
            );
        }

        this.logger.log(`✔ [${taskId}] 全部 ${totalCount} 张相片已分 ${batches.length} 批推送完毕`);
    }

    /**
     * 核心三维重建流水线（支持 CPU / GPU 全自动兼容 + 全程流式低内存处理）
     */
    private async executeReconstructionPipeline(
        taskId: string,
        pipelineOptions: { skipExtract?: boolean } = {},
    ) {
        const task = await this.taskRepo.findOne({ where: { id: taskId } });
        if (!task) return;

        try {
            // [步骤 1]: 解压照片压缩包（文件夹直传时跳过此步）
            if (!pipelineOptions.skipExtract) {
                await this.updateTaskStatus(taskId, ReconstructionStatus.EXTRACTING, 5, '正在流式解压照片压缩包...');
                let lastReportedAt = 0;
                await extractZipStreaming(task.zipPath!, task.imagesDir!, (extractedCount, totalEntries) => {
                    const now = Date.now();
                    if (now - lastReportedAt < 1200) return;
                    lastReportedAt = now;
                    const estPct = totalEntries > 0 ? 5 + Math.min(4, Math.floor((extractedCount / totalEntries) * 4)) : 6;
                    void this.updateTaskStatus(
                        taskId,
                        ReconstructionStatus.EXTRACTING,
                        estPct,
                        `正在流式解压相片 (已提取 ${extractedCount} 张)...`,
                    );
                });
            }

            // 递归搜索目录中的所有 jpg/jpeg 照片（兼容子目录，自动忽略 __MACOSX）
            const imagePaths = this.findImagesRecursively(task.imagesDir!);
            if (imagePaths.length === 0) {
                throw new Error('未检测到有效的 JPG/JPEG 格式无人机航拍相片！');
            }

            task.photoCount = imagePaths.length;
            await this.taskRepo.save(task);
            this.logger.log(`✔ [${taskId}] 就绪 ${imagePaths.length} 张相片`);

            // [步骤 2]: 组装默认稳妥基线 + 用户自定义 ODM 参数（去重合并，用户显式配置优先）
            const quality = task.options?.quality || 'low';
            const optionMap = new Map<string, any>([
                ['3d-tiles', true],            // 默认输出 Cesium 3D Tiles
                ['use-exif', true],            // 提取照片 GPS / POS 信息
                ['feature-quality', quality],  // 特征点提取清晰度
                ['pc-quality', 'lowest'],      // 稠密点云精细度基线（可由 odmOptions 覆盖）
                ['mesh-octree-depth', 8],      // 网格八叉树细分层级基线（可由 odmOptions 覆盖）
                ['skip-orthophoto', false],    // 默认输出二维正射影像（DOM），可由 odmOptions 覆盖
            ]);

            if (task.options?.withDem) {
                optionMap.set('dsm', true);
                optionMap.set('dtm', true);
            }

            const customOdmOptions = task.options?.odmOptions;
            if (customOdmOptions && typeof customOdmOptions === 'object') {
                for (const [key, value] of Object.entries(customOdmOptions)) {
                    if (value === undefined || value === null || value === '') continue;
                    optionMap.set(key, value);
                }
            }

            const options: Array<{ name: string; value: any }> = Array.from(optionMap.entries()).map(
                ([name, value]) => ({ name, value }),
            );

            // [步骤 3]: 初始化 NodeODM 任务 (/task/new/init)
            await this.updateTaskStatus(taskId, ReconstructionStatus.UPLOADING, 10, '正在向 NodeODM 引擎注册任务...');
            const initForm = new FormData();
            initForm.append('name', task.name);
            initForm.append('options', JSON.stringify(options));

            const initRes = await fetch(`${this.odmUrl}/task/new/init`, {
                method: 'POST',
                body: initForm,
            });
            if (!initRes.ok) {
                throw new Error(`NodeODM 任务初始化失败: ${initRes.status} ${initRes.statusText}`);
            }
            const { uuid: odmUuid } = await initRes.json();
            task.odmUuid = odmUuid;
            await this.taskRepo.save(task);
            this.logger.log(`✔ [${taskId}] 引擎任务注册成功，ODM UUID: ${odmUuid}`);

            // [步骤 4]: 分批将图片上传到 NodeODM (/task/new/upload/{uuid})
            await this.updateTaskStatus(
                taskId,
                ReconstructionStatus.UPLOADING,
                11,
                `准备分批推送 ${imagePaths.length} 张相片到引擎...`,
            );
            await this.uploadImagesToNodeOdmInBatches(taskId, odmUuid, imagePaths);

            // [步骤 5]: 正式提交并启动建模计算 (/task/new/commit/{uuid})
            await this.updateTaskStatus(taskId, ReconstructionStatus.PROCESSING, 20, '正在启动三维重建引擎...');
            const commitRes = await fetch(`${this.odmUrl}/task/new/commit/${odmUuid}`, {
                method: 'POST',
            });
            const commitJson: any = await commitRes.json().catch(() => ({}));
            if (!commitRes.ok || commitJson.error) {
                throw new Error(`启动建模失败: ${commitJson.error || commitRes.statusText}`);
            }
            this.logger.log(`✔ [${taskId}] NodeODM 建模已正式启动，开始轮询进度...`);

            // [步骤 6]: 启动轮询监听进度
            this.startPolling(taskId, odmUuid);
        } catch (err) {
            this.logger.error(`❌ [${taskId}] 流水线执行失败: ${err.message}`);
            await this.taskRepo.update(taskId, {
                status: ReconstructionStatus.FAILED,
                errorMessage: err.message,
                stage: '建模中断失败',
            });
            this.notifyTaskEvent('task_failed', {
                id: taskId,
                status: ReconstructionStatus.FAILED,
                errorMessage: err.message,
                stage: '建模中断失败',
            });
        }
    }

    /**
     * 轮询 NodeODM 进度与状态
     */
    private startPolling(taskId: string, odmUuid: string) {
        if (this.activePollers.has(taskId)) {
            clearInterval(this.activePollers.get(taskId)!);
        }

        let consecutiveNetworkErrors = 0;
        let consecutiveMissingTaskErrors = 0;

        const markPollingFailed = async (reason: string) => {
            clearInterval(interval);
            this.activePollers.delete(taskId);
            await this.taskRepo.update(taskId, {
                status: ReconstructionStatus.FAILED,
                stage: '引擎中断失败',
                errorMessage: reason,
            });
            this.logger.error(`❌ [${taskId}] 轮询中止并标记失败: ${reason}`);
            this.notifyTaskEvent('task_failed', {
                id: taskId,
                status: ReconstructionStatus.FAILED,
                stage: '引擎中断失败',
                errorMessage: reason,
            });
        };

        const interval = setInterval(async () => {
            try {
                const infoRes = await fetch(`${this.odmUrl}/task/${odmUuid}/info`, {
                    signal: AbortSignal.timeout(5000),
                });
                consecutiveNetworkErrors = 0;
                if (!infoRes.ok) {
                    const errBody = await infoRes.text().catch(() => '');
                    this.logger.warn(`获取任务 [${odmUuid}] 状态失败 (${infoRes.status}): ${errBody}`);
                    if (infoRes.status === 400 || infoRes.status === 404) {
                        consecutiveMissingTaskErrors += 1;
                        if (consecutiveMissingTaskErrors >= 5) {
                            await markPollingFailed(`NodeODM 中找不到任务 ${odmUuid}（引擎可能已重启并清理临时目录）`);
                        }
                    }
                    return;
                }
                consecutiveMissingTaskErrors = 0;
                const info = await infoRes.json();
                const code = info.status?.code;
                const progress = info.progress || 0;

                // 映射大致阶段文字
                let stageText = '三维重建计算中';
                if (progress < 25) stageText = '特征点提取与匹配';
                else if (progress < 55) stageText = '稀疏点云 SfM 重建';
                else if (progress < 75) stageText = '稠密点云与三角网剖分';
                else if (progress < 95) stageText = '纹理映射与 3D Tiles 分片转换';

                // code: 10=QUEUED, 20=RUNNING, 30=FAILED, 40=COMPLETED, 50=CANCELED
                if (code === 40) {
                    clearInterval(interval);
                    this.activePollers.delete(taskId);

                    const processingTimeSec = info.processingTime ? Math.round(info.processingTime / 1000) : null;

                    // 清理本地临时解压的照片文件夹（保留 package.zip 原始包）
                    const taskDir = path.resolve(process.cwd(), 'uploads/reconstruction', taskId);
                    const unzippedImagesDir = path.join(taskDir, 'images');
                    if (fs.existsSync(unzippedImagesDir)) {
                        fs.rmSync(unzippedImagesDir, { recursive: true, force: true });
                        this.logger.log(`🧹 [${taskId}] 已清理本地临时解压相片目录`);
                    }

                    // 成果先归档出引擎缓存目录（若为 split 分块任务则顺便合成根级 3D Tiles），再探测真实产物 URL
                    let archivedOk = false;
                    let archiveErrMsg = '';
                    try {
                        archivedOk = await this.archiveTaskArtifacts(odmUuid);
                    } catch (archiveErr: any) {
                        archiveErrMsg = archiveErr?.message || String(archiveErr);
                        this.logger.error(`❌ [${taskId}] 成果归档抛出异常（保留临时目录与引擎缓存）: ${archiveErrMsg}`);
                    }

                    if (!archivedOk) {
                        const reason = archiveErrMsg
                            ? `成果归档失败（临时目录与引擎缓存已保留）: ${archiveErrMsg}`
                            : '成果归档失败或完整性校验未通过（临时目录与引擎缓存已保留，可排查后重试）';
                        await this.taskRepo.update(taskId, {
                            status: ReconstructionStatus.FAILED,
                            stage: '成果归档失败',
                            errorMessage: reason,
                        });
                        this.notifyTaskEvent('task_failed', {
                            id: taskId,
                            status: ReconstructionStatus.FAILED,
                            stage: '成果归档失败',
                            errorMessage: reason,
                        });
                        return;
                    }

                    const completedInfo = this.inspectTaskArtifacts(odmUuid);
                    const tilesetUrl = completedInfo?.urls?.modelTiles || completedInfo?.urls?.pointcloudTiles || null;

                    // 归档确认后主动从 NodeODM 引擎移除任务：避免 tasks.json 与 odm_cache 无限累积，
                    // 也避免引擎重启时对残留任务目录做孤儿清理导致异常
                    if (archivedOk && completedInfo) {
                        try {
                            const removeBody = new URLSearchParams({ uuid: odmUuid });
                            const removeRes = await fetch(`${this.odmUrl}/task/remove`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                                body: removeBody.toString(),
                            });
                            if (removeRes.ok) {
                                this.logger.log(`🧹 [${taskId}] 已归档并移除引擎任务 ${odmUuid}`);
                            } else {
                                this.logger.warn(
                                    `归档后移除引擎任务失败 (HTTP ${removeRes.status}): ${odmUuid}`,
                                );
                            }
                        } catch (err: any) {
                            this.logger.warn(`归档后移除引擎任务异常: ${err?.message || err}`);
                        }
                    }

                    await this.taskRepo.update(taskId, {
                        status: ReconstructionStatus.SUCCESS,
                        progress: 100,
                        stage: '三维重建全部完成',
                        processingTime: processingTimeSec,
                        tilesetUrl: tilesetUrl as any,
                    });
                    this.logger.log(
                        `🎉 [${taskId}] 三维重建成功！耗时: ${processingTimeSec} 秒，三维入口: ${tilesetUrl || '无（仅二维/报告产物）'}`,
                    );

                    const completedTask = await this.taskRepo.findOne({ where: { id: taskId } });
                    const willSliceTerrain = Boolean(completedInfo && (completedInfo.hasDtm || completedInfo.hasDsm));
                    this.notifyTaskEvent(
                        'task_completed',
                        completedTask
                            ? {
                                  ...completedTask,
                                  tilesetUrl,
                                  artifacts: completedInfo?.urls || null,
                                  terrainSlicing: willSliceTerrain,
                              }
                            : {
                                  id: taskId,
                                  status: ReconstructionStatus.SUCCESS,
                                  progress: 100,
                                  stage: '三维重建全部完成',
                                  processingTime: processingTimeSec,
                                  tilesetUrl,
                                  artifacts: completedInfo?.urls || null,
                                  terrainSlicing: willSliceTerrain,
                              },
                    );

                    // 后台全自动串行执行 Quantized-Mesh 地形离线切片（不阻塞主建模成功状态返回）
                    if (willSliceTerrain) {
                        const configuredMaxZoom = completedTask?.options?.terrainMaxZoom;
                        void this.triggerTerrainTilesBackground(taskId, odmUuid, false, configuredMaxZoom);
                    }
                    return;
                }

                if (code === 30 || code === 50) {
                    clearInterval(interval);
                    this.activePollers.delete(taskId);

                    let errorMsg = 'NodeODM 引擎内部处理失败';
                    try {
                        const logRes = await fetch(`${this.odmUrl}/task/${odmUuid}/output?line=-20`);
                        const logs = await logRes.json();
                        errorMsg = Array.isArray(logs) ? logs.join('\n') : JSON.stringify(logs);
                    } catch {}

                    const finalStatus = code === 50 ? ReconstructionStatus.CANCELED : ReconstructionStatus.FAILED;
                    const finalStage = code === 50 ? '任务已取消' : '引擎处理失败';
                    await this.taskRepo.update(taskId, {
                        status: finalStatus,
                        stage: finalStage,
                        errorMessage: errorMsg,
                    });
                    this.logger.error(`❌ [${taskId}] 建模异常结束 (code ${code}): ${errorMsg}`);

                    this.notifyTaskEvent('task_failed', {
                        id: taskId,
                        status: finalStatus,
                        stage: finalStage,
                        errorMessage: errorMsg,
                    });
                    return;
                }

                // 正常运行中，更新实时进度；split 分块任务额外推断子块进度
                let finalProgress = Math.min(progress, 99);
                let finalStage = stageText;
                const splitInfo = this.inspectSplitProgress(odmUuid);
                if (splitInfo) {
                    const { done, total, active } = splitInfo;
                    finalStage = `分块重建 (${done}/${total})${active ? `：${active}` : ''}`;
                    if (done > 0 && total > done && info.processingTime > 0) {
                        const avgBlockMs = info.processingTime / done;
                        const remainMin = Math.max(1, Math.round((avgBlockMs * (total - done)) / 60000));
                        finalStage += ` · 预计剩余约 ${remainMin} 分钟`;
                    }
                    // 子块串行阶段平滑映射到 40% ~ 85%，避免长期定死在 39.15%
                    finalProgress = Math.max(
                        finalProgress,
                        Math.min(85, 40 + Math.round((done / total) * 45)),
                    );
                }

                await this.taskRepo.update(taskId, {
                    status: ReconstructionStatus.PROCESSING,
                    progress: finalProgress,
                    stage: finalStage,
                });
                this.notifyTaskEvent('task_updated', {
                    id: taskId,
                    status: ReconstructionStatus.PROCESSING,
                    progress: finalProgress,
                    stage: finalStage,
                });
            } catch (pollErr: any) {
                consecutiveNetworkErrors += 1;
                this.logger.warn(
                    `轮询出现异常 (${consecutiveNetworkErrors}/20): ${pollErr?.message || pollErr}`,
                );
                if (consecutiveNetworkErrors >= 20) {
                    await markPollingFailed(`连续 ${consecutiveNetworkErrors} 次无法连接 NodeODM 引擎: ${pollErr?.message || 'fetch failed'}`);
                }
            }
        }, 3000);

        this.activePollers.set(taskId, interval);
    }

    /**
     * 检查目标归档目录是否已经包含引擎缓存中的所有主成果（避免无模型任务/分块任务反复重拷贝）
     */
    private isArchiveComplete(srcDir: string, finalDest: string): boolean {
        if (!fs.existsSync(finalDest)) return false;

        const hasRootModel = fs.existsSync(path.join(srcDir, '3d_tiles', 'model', 'tileset.json'));
        const hasSubmodels = findSubmodelModelDirs(path.join(srcDir, 'submodels')).length > 0;
        const expectedRelPaths: string[] = [];

        if (hasRootModel || hasSubmodels) {
            expectedRelPaths.push(path.join('3d_tiles', 'model', 'tileset.json'));
        }
        if (fs.existsSync(path.join(srcDir, '3d_tiles', 'pointcloud', 'tileset.json'))) {
            expectedRelPaths.push(path.join('3d_tiles', 'pointcloud', 'tileset.json'));
        }
        if (fs.existsSync(path.join(srcDir, 'odm_orthophoto', 'odm_orthophoto.tif'))) {
            expectedRelPaths.push(path.join('odm_orthophoto', 'odm_orthophoto.tif'));
        }
        if (fs.existsSync(path.join(srcDir, 'odm_dem', 'dsm.tif'))) {
            expectedRelPaths.push(path.join('odm_dem', 'dsm.tif'));
        }
        if (fs.existsSync(path.join(srcDir, 'odm_dem', 'dtm.tif'))) {
            expectedRelPaths.push(path.join('odm_dem', 'dtm.tif'));
        }

        if (expectedRelPaths.length > 0) {
            return expectedRelPaths.every((rel) => fs.existsSync(path.join(finalDest, rel)));
        }

        return fs.existsSync(path.join(finalDest, 'task_output.txt')) || fs.existsSync(path.join(finalDest, 'options.json'));
    }

    /**
     * 扫描并修复存量分块归档（已拷贝 submodel_xxxx 到 3d_tiles/model 但缺失根 tileset.json 的情形）
     */
    private repairExistingSplitArchives() {
        if (!fs.existsSync(this.modelsDir)) return;
        try {
            const entries = fs.readdirSync(this.modelsDir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name.startsWith('.tmp-') || entry.name.startsWith('.bak-')) continue;
                const modelDir = path.join(this.modelsDir, entry.name, '3d_tiles', 'model');
                const repaired = repairArchivedSplitModelTilesetIfNeeded(modelDir);
                if (repaired) {
                    this.logger.log(
                        `🧩 [${entry.name}] 已自动合成分块 3D Tiles 根索引 (${repaired.submodelCount} 块, ${repaired.childCount} 根节点)`,
                    );
                }
            }
        } catch (err: any) {
            this.logger.warn(`扫描修复分块归档异常: ${err?.message || err}`);
        }
    }

    /**
     * 仅通过文件系统推断 split 分块任务的子块进度（不调用 docker，避免耦合与额外开销）。
     * 完工判据不绑定点云/`pc-ept`：开启了 3d-tiles 时以 submodel_xxxx/3d_tiles/model/tileset.json 为准，
     * 未开启时回退到纹理模型或正射产物；非 split 任务返回 null，保持原逻辑零影响。
     */
    private inspectSplitProgress(
        odmUuid: string,
    ): { total: number; done: number; active: string | null } | null {
        const submodelsRoot = path.join(this.odmDataDir, odmUuid, 'submodels');
        let entries: fs.Dirent[];
        try {
            if (!fs.existsSync(submodelsRoot)) return null;
            entries = fs
                .readdirSync(submodelsRoot, { withFileTypes: true })
                .filter((e) => e.isDirectory() && /^submodel_\d+$/i.test(e.name))
                .sort((a, b) => a.name.localeCompare(b.name));
        } catch {
            return null;
        }
        if (entries.length <= 1) return null;

        let done = 0;
        let active: string | null = null;
        let activeMtime = 0;

        for (const entry of entries) {
            const dir = path.join(submodelsRoot, entry.name);
            const finished =
                fs.existsSync(path.join(dir, '3d_tiles', 'model', 'tileset.json')) ||
                fs.existsSync(path.join(dir, 'odm_texturing_25d', 'odm_textured_model_geo.glb')) ||
                fs.existsSync(path.join(dir, 'odm_orthophoto', 'odm_orthophoto.tif'));
            if (finished) {
                done++;
                continue;
            }
            try {
                const mtime = fs.statSync(dir).mtimeMs;
                if (mtime > activeMtime) {
                    activeMtime = mtime;
                    active = entry.name;
                }
            } catch {
                // 忽略单个目录 stat 失败，不影响整体进度推断
            }
        }

        return { total: entries.length, done, active };
    }

    /**
     * 将 NodeODM 缓存中的精炼成果归档到引擎清理不到的对外目录
     * （NodeODM 会按 48h 规则/孤儿目录清理 odm_cache，成果必须提前搬离）
     */
    private async archiveTaskArtifacts(odmUuid: string): Promise<boolean> {
        const srcDir = path.join(this.odmDataDir, odmUuid);
        if (!fs.existsSync(srcDir)) {
            this.logger.warn(`⚠️ [${odmUuid}] 引擎缓存目录不存在，跳过成果归档`);
            return false;
        }

        const finalDest = path.join(this.modelsDir, odmUuid);
        const rescuedModelDir = path.join(finalDest, '3d_tiles', 'model');
        repairArchivedSplitModelTilesetIfNeeded(rescuedModelDir);

        if (this.isArchiveComplete(srcDir, finalDest)) {
            this.logger.log(`📦 [${odmUuid}] 成果已完整归档，跳过重复拷贝`);
            return true;
        }

        // 先拷贝到临时目录再安全切换（finalDest -> bak -> tmp -> finalDest），失败保留 tmp 与引擎缓存
        const stamp = Date.now();
        const tmpDest = path.join(this.modelsDir, `.tmp-${odmUuid}-${stamp}`);
        const bakDest = path.join(this.modelsDir, `.bak-${odmUuid}-${stamp}`);
        let movedOldToBak = false;

        try {
            await fs.promises.mkdir(tmpDest, { recursive: true });

            for (const dir of ARCHIVE_DIRS) {
                const src = path.join(srcDir, dir);
                if (fs.existsSync(src)) {
                    await fs.promises.cp(src, path.join(tmpDest, dir), { recursive: true, force: true });
                }
            }
            for (const file of ARCHIVE_FILES) {
                const src = path.join(srcDir, file);
                if (fs.existsSync(src)) {
                    await fs.promises.copyFile(src, path.join(tmpDest, file));
                }
            }
            const glbSrc = path.join(srcDir, ARCHIVE_GLB);
            if (fs.existsSync(glbSrc)) {
                await fs.promises.mkdir(path.join(tmpDest, path.dirname(ARCHIVE_GLB)), { recursive: true });
                await fs.promises.copyFile(glbSrc, path.join(tmpDest, ARCHIVE_GLB));
            }
            this.copyReportCharts(srcDir, tmpDest);

            // 若为 split-merge 任务，根目录没有 3d_tiles/model，需要从 submodels/*/3d_tiles/model 归档并合成根 tileset.json
            const mergedModelInfo = await archiveAndMergeSubmodelModels(srcDir, path.join(tmpDest, '3d_tiles', 'model'));
            if (mergedModelInfo) {
                this.logger.log(
                    `🧩 [${odmUuid}] 分块任务已归档并合成 3D Tiles 根索引 (${mergedModelInfo.submodelCount} 个子块, ${mergedModelInfo.childCount} 个根节点)`,
                );
            }

            // 保留旧归档中可能已切好的本地真地形目录，避免重归档覆盖
            const prevTerrainDir = path.join(finalDest, 'terrain_tiles');
            const tmpTerrainDir = path.join(tmpDest, 'terrain_tiles');
            if (fs.existsSync(prevTerrainDir) && !fs.existsSync(tmpTerrainDir)) {
                await fs.promises.cp(prevTerrainDir, tmpTerrainDir, { recursive: true, force: true });
            }

            if (!this.isArchiveComplete(srcDir, tmpDest)) {
                throw new Error('临时归档目录缺少预期的主成果文件');
            }

            if (fs.existsSync(finalDest)) {
                fs.renameSync(finalDest, bakDest);
                movedOldToBak = true;
            }
            try {
                fs.renameSync(tmpDest, finalDest);
            } catch (swapErr) {
                if (movedOldToBak && fs.existsSync(bakDest) && !fs.existsSync(finalDest)) {
                    try {
                        fs.renameSync(bakDest, finalDest);
                    } catch (restoreErr: any) {
                        this.logger.error(
                            `❌ [${odmUuid}] 还原旧归档备份失败 (${bakDest}): ${restoreErr?.message || restoreErr}`,
                        );
                    }
                }
                throw swapErr;
            }

            if (!this.isArchiveComplete(srcDir, finalDest)) {
                this.logger.error(`❌ [${odmUuid}] 归档后完整性校验失败: ${finalDest}`);
                if (movedOldToBak && fs.existsSync(bakDest)) {
                    try {
                        if (fs.existsSync(finalDest)) {
                            fs.rmSync(finalDest, { recursive: true, force: true });
                        }
                        fs.renameSync(bakDest, finalDest);
                        this.logger.warn(`↩️ [${odmUuid}] 已从备份还原旧归档: ${finalDest}`);
                    } catch (restoreErr: any) {
                        this.logger.error(
                            `❌ [${odmUuid}] 校验失败后还原旧归档备份失败 (${bakDest}): ${restoreErr?.message || restoreErr}`,
                        );
                    }
                }
                return false;
            }

            if (movedOldToBak && fs.existsSync(bakDest)) {
                try {
                    fs.rmSync(bakDest, { recursive: true, force: true });
                } catch (cleanupErr: any) {
                    this.logger.warn(`⚠️ [${odmUuid}] 清理旧归档备份 ${bakDest} 失败: ${cleanupErr?.message || cleanupErr}`);
                }
            }

            this.logger.log(`📦 [${odmUuid}] 成果已归档至 ${finalDest}`);
            return true;
        } catch (err: any) {
            this.logger.error(
                `❌ [${odmUuid}] 成果归档失败（已保留临时目录 ${tmpDest} 与引擎缓存）: ${err?.message || err}`,
            );
            return false;
        }
    }

    /**
     * 归档 OpenSfM / ODM 生成的质检可视化图表 (.png) 到 odm_report/charts
     * （不拷贝大型中间文件，仅保留轻量化诊断图片）
     */
    private copyReportCharts(srcDir: string, destDir: string): boolean {
        const statsDir = path.join(srcDir, 'opensfm', 'stats');
        if (!fs.existsSync(statsDir)) return false;

        const targetDir = path.join(destDir, 'odm_report', 'charts');
        try {
            const files = fs.readdirSync(statsDir).filter((f) => f.toLowerCase().endsWith('.png'));
            if (files.length === 0) return false;
            fs.mkdirSync(targetDir, { recursive: true });
            for (const file of files) {
                fs.copyFileSync(path.join(statsDir, file), path.join(targetDir, file));
            }
            return true;
        } catch (err: any) {
            this.logger.warn(`拷贝质检图表资源异常: ${err?.message || err}`);
            return false;
        }
    }

    private readJsonFileSafe(filePath: string): any | null {
        if (!fs.existsSync(filePath)) return null;
        try {
            return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        } catch {
            return null;
        }
    }

    /**
     * 从归档目录读取任务日志尾部（引擎缓存被清理后的兜底）
     */
    private readArchivedLogTail(odmUuid: string, lines: number): string[] | null {
        const logPath = path.join(this.modelsDir, odmUuid, 'task_output.txt');
        if (!fs.existsSync(logPath)) return null;
        try {
            const content = fs.readFileSync(logPath, 'utf-8');
            return content.split(/\r?\n/).filter(Boolean).slice(-lines);
        } catch {
            return null;
        }
    }

    /**
     * 递归查找目录下的所有 JPG 相片
     */
    private findImagesRecursively(dir: string): string[] {
        const results: string[] = [];
        if (!fs.existsSync(dir)) return results;

        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                results.push(...this.findImagesRecursively(fullPath));
            } else if (isAllowedAerialImage(entry.name)) {
                results.push(fullPath);
            }
        }
        return results;
    }

    private async updateTaskStatus(taskId: string, status: ReconstructionStatus, progress: number, stage: string) {
        await this.taskRepo.update(taskId, { status, progress, stage });
        this.notifyTaskEvent('task_updated', { id: taskId, status, progress, stage });
    }

    /**
     * 服务重启恢复未完成的任务
     */
    private async resumeUnfinishedTasks() {
        try {
            const inFlightTasks = await this.taskRepo.find({
                where: [
                    { status: ReconstructionStatus.PROCESSING },
                    { status: ReconstructionStatus.UPLOADING },
                    { status: ReconstructionStatus.QUEUED },
                ],
            });
            for (const task of inFlightTasks) {
                if (task.odmUuid) {
                    this.logger.log(`🔄 恢复对任务 [${task.id}] (ODM: ${task.odmUuid}) 的状态监听`);
                    this.startPolling(task.id, task.odmUuid);
                }
            }
        } catch (err) {
            this.logger.warn(`无法恢复未完成任务: ${err.message}`);
        }
    }

    /**
     * 探测指定 odmUuid 在归档目录或引擎缓存目录中已产出的成果与静态访问 URL
     */
    private inspectTaskArtifacts(odmUuid?: string | null) {
        if (!odmUuid) return null;

        const archiveDir = path.join(this.modelsDir, odmUuid);
        const cacheDir = path.join(this.odmDataDir, odmUuid);

        const resolveTaskFile = (...segments: string[]): string | null => {
            const inArchive = path.join(archiveDir, ...segments);
            if (fs.existsSync(inArchive)) return inArchive;
            const inCache = path.join(cacheDir, ...segments);
            if (fs.existsSync(inCache)) return inCache;
            return null;
        };

        const urlPrefix = `/api/models/${encodeURIComponent(odmUuid)}`;
        const hasOrthoPng = Boolean(resolveTaskFile('odm_orthophoto', 'odm_orthophoto.png'));
        const hasOrthoTif = Boolean(resolveTaskFile('odm_orthophoto', 'odm_orthophoto.tif'));
        const hasOrthoTiles = Boolean(resolveTaskFile('orthophoto_tiles', 'tilemapresource.xml'));
        const hasDsmTiles = Boolean(resolveTaskFile('dsm_tiles', 'tilemapresource.xml'));
        const hasDtmTiles = Boolean(resolveTaskFile('dtm_tiles', 'tilemapresource.xml'));
        const hasReportPdf = Boolean(resolveTaskFile('odm_report', 'report.pdf'));
        const hasPointcloudTiles = Boolean(resolveTaskFile('3d_tiles', 'pointcloud', 'tileset.json'));
        const hasModelTiles = Boolean(resolveTaskFile('3d_tiles', 'model', 'tileset.json'));
        const hasGlb = Boolean(resolveTaskFile('odm_texturing', 'odm_textured_model_geo.glb'));
        const hasDsm = Boolean(resolveTaskFile('odm_dem', 'dsm.tif'));
        const hasDtm = Boolean(resolveTaskFile('odm_dem', 'dtm.tif'));
        const hasTerrainDtm = Boolean(resolveTaskFile('terrain_tiles', 'dtm', 'layer.json'));
        const hasTerrainDsm = Boolean(resolveTaskFile('terrain_tiles', 'dsm', 'layer.json'));
        const hasTerrainDtmExtent = Boolean(resolveTaskFile('terrain_tiles', 'dtm', 'extent.json'));
        const hasTerrainDsmExtent = Boolean(resolveTaskFile('terrain_tiles', 'dsm', 'extent.json'));
        const hasShotsGeojson = Boolean(resolveTaskFile('odm_report', 'shots.geojson'));

        return {
            archiveDir,
            cacheDir,
            resolveTaskFile,
            urlPrefix,
            hasOrthoPng,
            hasOrthoTif,
            hasOrthoTiles,
            hasDsmTiles,
            hasDtmTiles,
            hasReportPdf,
            hasPointcloudTiles,
            hasModelTiles,
            hasGlb,
            hasDsm,
            hasDtm,
            hasTerrainDtm,
            hasTerrainDsm,
            hasShotsGeojson,
            urls: {
                orthophotoPng: hasOrthoPng ? `${urlPrefix}/odm_orthophoto/odm_orthophoto.png` : null,
                orthophotoTif: hasOrthoTif ? `${urlPrefix}/odm_orthophoto/odm_orthophoto.tif` : null,
                orthophotoTiles: hasOrthoTiles ? `${urlPrefix}/orthophoto_tiles` : null,
                dsmTiles: hasDsmTiles ? `${urlPrefix}/dsm_tiles` : null,
                dtmTiles: hasDtmTiles ? `${urlPrefix}/dtm_tiles` : null,
                terrainDtm: hasTerrainDtm ? `${urlPrefix}/terrain_tiles/dtm` : null,
                terrainDsm: hasTerrainDsm ? `${urlPrefix}/terrain_tiles/dsm` : null,
                terrainDtmExtent: hasTerrainDtmExtent ? `${urlPrefix}/terrain_tiles/dtm/extent.json` : null,
                terrainDsmExtent: hasTerrainDsmExtent ? `${urlPrefix}/terrain_tiles/dsm/extent.json` : null,
                hasDtm,
                hasDsm,
                reportPdf: hasReportPdf ? `${urlPrefix}/odm_report/report.pdf` : null,
                modelTiles: hasModelTiles ? `${urlPrefix}/3d_tiles/model/tileset.json` : null,
                pointcloudTiles: hasPointcloudTiles ? `${urlPrefix}/3d_tiles/pointcloud/tileset.json` : null,
                glb: hasGlb ? `${urlPrefix}/odm_texturing/odm_textured_model_geo.glb` : null,
                shotsGeojson: hasShotsGeojson ? `${urlPrefix}/odm_report/shots.geojson` : null,
            },
        };
    }

    /**
     * 分页查询任务列表
     */
    async findAll(dto: QueryTaskDto) {
        const { page = 1, pageSize = 10, status, flightId } = dto;
        const query = this.taskRepo.createQueryBuilder('task');

        if (status) {
            query.andWhere('task.status = :status', { status });
        }
        if (flightId) {
            query.andWhere('task.flightId = :flightId', { flightId });
        }

        query.orderBy('task.createdAt', 'DESC');
        query.skip((page - 1) * pageSize).take(pageSize);

        const [rows, total] = await query.getManyAndCount();
        const list = rows.map((task) => {
            if (task.status !== ReconstructionStatus.SUCCESS || !task.odmUuid) {
                return task;
            }
            const info = this.inspectTaskArtifacts(task.odmUuid);
            const resolvedTilesetUrl = info ? info.urls.modelTiles || info.urls.pointcloudTiles : task.tilesetUrl;
            return {
                ...task,
                tilesetUrl: resolvedTilesetUrl,
                artifacts: info?.urls || null,
                terrainSlicing: this.activeTerrainJobs.has(task.odmUuid),
                terrainError: this.terrainErrors.get(task.odmUuid) || null,
            };
        });
        return { list, total, page, pageSize };
    }

    /**
     * 查询任务详情（同时从 NodeODM 获取引擎实时状态）
     */
    private async getTaskEntityOrThrow(id: string): Promise<ReconstructionTask> {
        const task = await this.taskRepo.findOne({ where: { id } });
        if (!task) {
            throw new NotFoundException(`任务不存在: ${id}`);
        }
        return task;
    }

    /**
     * 查询任务详情（同步以磁盘实际产物覆盖历史 tilesetUrl，保证新旧任务走单一入口）
     */
    async findOne(id: string) {
        const task = await this.getTaskEntityOrThrow(id);
        if (task.status !== ReconstructionStatus.SUCCESS || !task.odmUuid) {
            return task;
        }
        const info = this.inspectTaskArtifacts(task.odmUuid);
        const resolvedTilesetUrl = info ? info.urls.modelTiles || info.urls.pointcloudTiles : task.tilesetUrl;
        return {
            ...task,
            tilesetUrl: resolvedTilesetUrl,
            artifacts: info?.urls || null,
            terrainSlicing: this.activeTerrainJobs.has(task.odmUuid),
            terrainError: this.terrainErrors.get(task.odmUuid) || null,
        };
    }

    /**
     * 获取任务的结构化中文质检报告数据（兼容历史归档与引擎缓存兜底）
     */
    async getTaskReport(id: string) {
        const task = await this.getTaskEntityOrThrow(id);
        if (!task.odmUuid) {
            throw new BadRequestException('该任务尚未提交至 NodeODM 引擎，暂无质检报告数据');
        }

        const odmUuid = task.odmUuid;
        const inspected = this.inspectTaskArtifacts(odmUuid)!;
        const { archiveDir, cacheDir, resolveTaskFile, urlPrefix } = inspected;

        // 对已完成但尚未归档图表目录的存量任务做一次懒同步
        const archivedChartsDir = path.join(archiveDir, 'odm_report', 'charts');
        if (fs.existsSync(archiveDir) && !fs.existsSync(archivedChartsDir) && fs.existsSync(cacheDir)) {
            this.copyReportCharts(cacheDir, archiveDir);
        }

        const statsPath = resolveTaskFile('odm_report', 'stats.json');
        const shotsPath = resolveTaskFile('odm_report', 'shots.geojson');
        const boundsPath = resolveTaskFile('odm_georeferencing', 'odm_georeferenced_model.bounds.geojson');
        const camerasPath = resolveTaskFile('cameras.json');
        const imagesPath = resolveTaskFile('images.json');
        const coordsPath = resolveTaskFile('odm_georeferencing', 'coords.txt');

        const stats = statsPath ? this.readJsonFileSafe(statsPath) : null;
        const shots = shotsPath ? this.readJsonFileSafe(shotsPath) : null;
        const bounds = boundsPath ? this.readJsonFileSafe(boundsPath) : null;
        const cameras = camerasPath ? this.readJsonFileSafe(camerasPath) : null;
        const images = imagesPath ? this.readJsonFileSafe(imagesPath) : null;

        let projSummary: string | null = null;
        if (coordsPath) {
            try {
                const lines = fs.readFileSync(coordsPath, 'utf-8').split(/\r?\n/).filter(Boolean);
                projSummary = lines.slice(0, 2).join(' / ') || null;
            } catch {}
        }

        const {
            hasPointcloudTiles,
            hasModelTiles,
            hasGlb,
            hasDsm,
            hasDtm,
            urls,
        } = inspected;

        // 查找已归档的 charts 或仍驻留缓存的 opensfm/stats/*.png
        let chartBaseUrl = `${urlPrefix}/odm_report/charts`;
        let chartDir = fs.existsSync(archivedChartsDir) ? archivedChartsDir : '';
        if (!chartDir) {
            const cacheStatsDir = path.join(cacheDir, 'opensfm', 'stats');
            if (fs.existsSync(cacheStatsDir)) {
                chartDir = cacheStatsDir;
                chartBaseUrl = `${urlPrefix}/opensfm/stats`;
            }
        }

        const charts: Record<string, string | string[]> = {};
        if (chartDir) {
            const pngFiles = fs.readdirSync(chartDir).filter((f) => f.toLowerCase().endsWith('.png'));
            const findOne = (name: string) => (pngFiles.includes(name) ? `${chartBaseUrl}/${encodeURIComponent(name)}` : '');
            const findPrefix = (prefix: string) =>
                pngFiles.filter((f) => f.startsWith(prefix)).map((f) => `${chartBaseUrl}/${encodeURIComponent(f)}`);

            if (findOne('topview.png')) charts.topview = findOne('topview.png');
            if (findOne('overlap.png')) charts.overlap = findOne('overlap.png');
            if (findOne('overlap_diagram_legend.png')) charts.overlapLegend = findOne('overlap_diagram_legend.png');
            if (findOne('dsm.png')) charts.dsm = findOne('dsm.png');
            if (findOne('dtm.png')) charts.dtm = findOne('dtm.png');
            if (findOne('dsm_gradient.png')) charts.dsmGradient = findOne('dsm_gradient.png');
            if (findOne('matchgraph.png')) charts.matchgraph = findOne('matchgraph.png');
            if (findOne('residual_histogram.png')) charts.residualHistogram = findOne('residual_histogram.png');

            const heatmaps = findPrefix('heatmap_');
            if (heatmaps.length > 0) charts.heatmaps = heatmaps;
            const residuals = findPrefix('residuals_');
            if (residuals.length > 0) charts.residuals = residuals;
        }

        return {
            task: {
                id: task.id,
                name: task.name,
                flightId: task.flightId,
                status: task.status,
                photoCount: task.photoCount,
                processingTime: task.processingTime,
                odmUuid: task.odmUuid,
                options: task.options,
                createdAt: task.createdAt,
            },
            projSummary,
            stats,
            shots,
            bounds,
            cameras,
            images,
            assets: {
                orthophotoPng: urls.orthophotoPng,
                orthophotoTif: urls.orthophotoTif,
                orthophotoTiles: urls.orthophotoTiles,
                dsmTiles: urls.dsmTiles,
                dtmTiles: urls.dtmTiles,
                terrainDtm: urls.terrainDtm,
                terrainDsm: urls.terrainDsm,
                terrainDtmExtent: urls.terrainDtmExtent,
                terrainDsmExtent: urls.terrainDsmExtent,
                shotsGeojson: urls.shotsGeojson,
                reportPdf: urls.reportPdf,
                hasModelTiles,
                hasPointcloudTiles,
                hasGlb,
                hasDsm,
                hasDtm,
                charts,
            },
        };
    }

    /**
     * 触发后台离线地形切片（ctb-tile Quantized-Mesh），支持并发去重、预检与失败原因回传
     */
    async triggerTerrainTilesBackground(
        taskId: string,
        odmUuid: string,
        force = false,
        maxZoom?: number,
    ): Promise<{ result: any; error: string | null }> {
        if (this.activeTerrainJobs.has(odmUuid)) {
            return this.activeTerrainJobs.get(odmUuid)!;
        }

        const archiveDir = path.join(this.modelsDir, odmUuid);
        const cacheDir = path.join(this.odmDataDir, odmUuid);
        const targetBase = fs.existsSync(path.join(archiveDir, 'odm_dem')) ? archiveDir : cacheDir;

        const job = (async (): Promise<{ result: any; error: string | null }> => {
            this.terrainErrors.delete(odmUuid);
            this.notifyTaskEvent('task_updated', {
                id: taskId,
                odmUuid,
                terrainSlicing: true,
                terrainError: null,
            });
            try {
                const res = await generateTerrainTilesForTask(targetBase, {
                    force,
                    maxZoom,
                    onKindCompleted: () => {
                        const partial = this.inspectTaskArtifacts(odmUuid);
                        this.notifyTaskEvent('task_updated', {
                            id: taskId,
                            odmUuid,
                            terrainSlicing: true,
                            terrainError: null,
                            artifacts: partial?.urls || null,
                        });
                    },
                });
                this.terrainErrors.delete(odmUuid);
                return { result: res, error: null };
            } catch (err: any) {
                const reason = err?.message || classifyDockerTerrainError(err).reason;
                this.terrainErrors.set(odmUuid, reason);
                this.logger.warn(`⚠️ [${odmUuid}] 自动 Quantized-Mesh 地形切片失败（不影响三维成果浏览）: ${reason}`);
                return { result: null, error: reason };
            } finally {
                this.activeTerrainJobs.delete(odmUuid);
                const updated = this.inspectTaskArtifacts(odmUuid);
                this.notifyTaskEvent('task_updated', {
                    id: taskId,
                    odmUuid,
                    terrainSlicing: false,
                    terrainError: this.terrainErrors.get(odmUuid) || null,
                    artifacts: updated?.urls || null,
                });
            }
        })();

        this.activeTerrainJobs.set(odmUuid, job);
        return job;
    }

    /**
     * 手动触发指定已完成任务的离线地形切片（兼用于历史存量任务补切）
     */
    async generateTerrainTilesByTaskId(id: string, force = false, maxZoom?: number) {
        const task = await this.getTaskEntityOrThrow(id);
        if (!task.odmUuid) {
            throw new BadRequestException('该任务尚无引擎成果目录');
        }
        const inspected = this.inspectTaskArtifacts(task.odmUuid);
        if (!inspected || (!inspected.hasDtm && !inspected.hasDsm)) {
            throw new BadRequestException('该任务未包含 odm_dem 高程数据（dtm.tif / dsm.tif），无法切地形瓦片');
        }
        const targetMaxZoom = Number.isFinite(maxZoom) ? maxZoom : task.options?.terrainMaxZoom;
        const jobOutcome = await this.triggerTerrainTilesBackground(task.id, task.odmUuid, force, targetMaxZoom);
        const updated = this.inspectTaskArtifacts(task.odmUuid);
        return {
            success: Boolean(jobOutcome?.result),
            reason: jobOutcome?.error || null,
            artifacts: updated?.urls || null,
            meta: jobOutcome?.result || null,
        };
    }

    /**
     * 单点经纬度高程查询：返回 DTM 地面海拔、DSM 表面海拔与地物净高 (DSM - DTM)
     */
    async sampleDemElevation(odmUuid: string, lon: number, lat: number) {
        if (!odmUuid || !Number.isFinite(lon) || !Number.isFinite(lat)) {
            throw new BadRequestException('经纬度参数不合法');
        }
        const archiveDir = path.join(this.modelsDir, odmUuid);
        const cacheDir = path.join(this.odmDataDir, odmUuid);
        return sampleDemAtLonLat([archiveDir, cacheDir], lon, lat);
    }

    /**
     * 获取任务的实时控制台日志
     */
    async getTaskLogs(id: string, lines = 50) {
        const task = await this.getTaskEntityOrThrow(id);
        if (!task.odmUuid) {
            return { logs: ['任务尚未提交到 NodeODM 引擎'] };
        }
        try {
            const logRes = await fetch(`${this.odmUrl}/task/${task.odmUuid}/output?line=-${lines}`);
            if (!logRes.ok) throw new Error(`获取日志失败: ${logRes.status}`);
            const logs = await logRes.json();
            return { logs: Array.isArray(logs) ? logs : [logs] };
        } catch (e) {
            // 引擎侧任务可能已被清理，回退读取归档副本
            const archivedLogs = this.readArchivedLogTail(task.odmUuid, lines);
            if (archivedLogs) return { logs: archivedLogs };
            return { logs: [`获取日志失败: ${e.message}`] };
        }
    }

    /**
     * 手动取消任务
     */
    async cancelTask(id: string) {
        const task = await this.getTaskEntityOrThrow(id);
        if (task.odmUuid) {
            this.terrainErrors.delete(task.odmUuid);
            try {
                const cancelBody = new URLSearchParams({ uuid: task.odmUuid });
                await fetch(`${this.odmUrl}/task/cancel`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: cancelBody.toString(),
                });
            } catch (e) {
                this.logger.warn(`取消引擎任务失败: ${e.message}`);
            }
        }
        if (this.activePollers.has(id)) {
            clearInterval(this.activePollers.get(id)!);
            this.activePollers.delete(id);
        }
        await this.taskRepo.update(id, {
            status: ReconstructionStatus.CANCELED,
            stage: '已手动取消',
        });
        this.notifyTaskEvent('task_updated', {
            id,
            status: ReconstructionStatus.CANCELED,
            stage: '已手动取消',
        });
        return { success: true, message: '任务已取消' };
    }

    /**
     * 删除任务记录及本地所有成果与中间缓存（100% 彻底清理）
     */
    async removeTask(id: string) {
        const task = await this.getTaskEntityOrThrow(id);
        if (this.activePollers.has(id)) {
            clearInterval(this.activePollers.get(id)!);
            this.activePollers.delete(id);
        }

        // 1. 彻底清理 NodeODM 引擎侧任务与 odm_data 物理缓存
        if (task.odmUuid) {
            this.terrainErrors.delete(task.odmUuid);
            try {
                const removeBody = new URLSearchParams({ uuid: task.odmUuid });
                await fetch(`${this.odmUrl}/task/remove`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: removeBody.toString(),
                });
            } catch (e) {
                this.logger.warn(`通知 NodeODM 清理引擎任务提示: ${e.message}`);
            }

            try {
                const odmTaskDir = path.join(this.odmDataDir, task.odmUuid);
                if (fs.existsSync(odmTaskDir)) {
                    fs.rmSync(odmTaskDir, { recursive: true, force: true });
                }
            } catch (e) {
                this.logger.warn(`清理 odm_data 物理目录异常: ${e.message}`);
            }

            try {
                const archiveDir = path.join(this.modelsDir, task.odmUuid);
                if (fs.existsSync(archiveDir)) {
                    fs.rmSync(archiveDir, { recursive: true, force: true });
                }
            } catch (e) {
                this.logger.warn(`清理成果归档目录异常: ${e.message}`);
            }
        }

        // 2. 彻底清理任务专属存储目录 uploads/reconstruction/${id} (包含归档模型与原始包)
        const taskDir = path.resolve(process.cwd(), 'uploads/reconstruction', id);
        if (fs.existsSync(taskDir)) {
            fs.rmSync(taskDir, { recursive: true, force: true });
        }

        // 3. 从数据库彻底移除记录并广播删除事件
        await this.taskRepo.remove(task);
        this.notifyTaskEvent('task_deleted', { id });
        return { success: true, message: '任务及所有相关文件已彻底删除' };
    }
}
