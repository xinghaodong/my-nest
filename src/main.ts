import { NestFactory, Reflector } from '@nestjs/core';
import { AppModule } from './app.module';
import { ResponseInterceptor } from './common/response';
import { HttpExceptionFilter } from './common/requestFailed';
import { BadRequestException, HttpException, HttpStatus, Logger, ValidationError, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// 自定义转换逻辑
import * as bodyParser from 'body-parser';
import { JwtAuthGuard } from './auth/jwt.auth.guard';
import { RedisService } from './common/redis/redis.service';
import { join, resolve } from 'path';
import * as fs from 'fs';
import { NestExpressApplication } from '@nestjs/platform-express';
async function bootstrap() {
    // 加上泛型 <NestExpressApplication>
    const app = await NestFactory.create<NestExpressApplication>(AppModule);
    const configService = app.get(ConfigService);

    // 1. 最优先开启全局 CORS (允许动态反射来源、方法与请求头，完美支持 credentials)
    app.enableCors({
        origin: true,
        methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
        allowedHeaders: '*',
        credentials: true,
    });

    // 静态资源跨域与缓存响应头配置（解决 Cesium 3D Tiles / b3dm / quantized-mesh .terrain 跨域与 gzip 解析问题）
    const IMMUTABLE_TILE_ASSET_RE = /\.(glb|b3dm|pnts|i3dm|cmpt|ktx2|webp|png|jpe?g|bin|terrain)$/i;
    const setCommonStaticHeaders = (res: any, filePath: string, enableTileCache = false) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', '*');
        if (typeof filePath === 'string') {
            const lower = filePath.toLowerCase();
            if (lower.endsWith('.terrain')) {
                res.setHeader('Content-Type', 'application/vnd.quantized-mesh');
                // ctb-tile 输出的 .terrain 默认为 gzip 压缩二进制，若未带 Content-Encoding: gzip，浏览器不会自动解压
                try {
                    const fd = fs.openSync(filePath, 'r');
                    const head = Buffer.alloc(2);
                    const bytesRead = fs.readSync(fd, head, 0, 2, 0);
                    fs.closeSync(fd);
                    if (bytesRead === 2 && head[0] === 0x1f && head[1] === 0x8b) {
                        res.setHeader('Content-Encoding', 'gzip');
                    }
                } catch {}
            } else if (lower.endsWith('layer.json') || lower.endsWith('extent.json')) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
            }

            if (enableTileCache) {
                if (lower.endsWith('.json')) {
                    res.setHeader('Cache-Control', 'no-cache');
                } else if (IMMUTABLE_TILE_ASSET_RE.test(lower)) {
                    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                }
            }
        }
    };
    const staticOptions = {
        setHeaders: (res: any, filePath: string) => setCommonStaticHeaders(res, filePath, false),
    };
    const modelsStaticOptions = {
        setHeaders: (res: any, filePath: string) => setCommonStaticHeaders(res, filePath, true),
    };

    // 静态资源托管：上传附件目录
    const uploadsPath = join(process.cwd(), 'uploads');
    app.useStaticAssets(uploadsPath, { prefix: '/uploads', ...staticOptions });
    app.useStaticAssets(uploadsPath, { prefix: '/api/uploads', ...staticOptions });

    // 静态资源托管：实景三维成果目录 (Cesium 可直接跨域请求)
    // 优先托管成果归档目录（NodeODM 清理不到），再回退引擎缓存目录（兼容历史任务）
    const rawModelsDir = configService.get<string>('MODELS_DIR', 'uploads/models');
    const modelsPath = resolve(process.cwd(), rawModelsDir);
    if (!fs.existsSync(modelsPath)) {
        fs.mkdirSync(modelsPath, { recursive: true });
    }
    const rawOdmDataDir = configService.get<string>('ODM_DATA_DIR', 'uploads/odm_cache');
    const odmDataPath = resolve(process.cwd(), rawOdmDataDir);
    if (!fs.existsSync(odmDataPath)) {
        fs.mkdirSync(odmDataPath, { recursive: true });
    }
    app.useStaticAssets(modelsPath, { prefix: '/models', ...modelsStaticOptions });
    app.useStaticAssets(modelsPath, { prefix: '/api/models', ...modelsStaticOptions });
    app.useStaticAssets(odmDataPath, { prefix: '/models', ...modelsStaticOptions });
    app.useStaticAssets(odmDataPath, { prefix: '/api/models', ...modelsStaticOptions });

    app.setGlobalPrefix('api');

    // 配置 Multer
    // const upload = multer({
    //     dest: 'uploads/',
    // });
    // app.use('/api/upload', upload.single('avatar'));
    app.use(
        bodyParser.json({
            reviver: (key, value) => (value === '' ? null : value), // 空字符串全局转换为 null
        }),
    );
    // 注册全局拦截器
    // 凡是“成功”的请求，全走这里包装成 { code: 200, message: '操作成功', data }
    app.useGlobalInterceptors(new ResponseInterceptor());
    // 启用全局验证管道
    app.useGlobalPipes(
        new ValidationPipe({
            transform: true, // 自动转换数据类型
            whitelist: false, // 是否剔除未声明的字段
            forbidNonWhitelisted: false, // 是否禁止未声明字段的存在
            transformOptions: {
                enableImplicitConversion: true, // 禁用隐式类型转换
                exposeUnsetFields: false, // 防止未设置字段被影响
            },
            exceptionFactory: (errors: ValidationError[]) => {
                // 递归提取所有字段校验失败的提示信息
                const extractErrors = (errList: ValidationError[]): string[] => {
                    const result: string[] = [];
                    for (const err of errList) {
                        if (err.constraints) {
                            // 🌟 软件工程人性化校验优先级：存在性 (isNotEmpty) > 类型 (isString/isNumber) > 格式
                            // 彻底避免未填写时却提示“必须为字符串”这种机械式反直觉问题
                            if (err.constraints.isNotEmpty) {
                                result.push(err.constraints.isNotEmpty);
                            }
                            for (const [key, msg] of Object.entries(err.constraints)) {
                                if (key !== 'isNotEmpty') {
                                    result.push(msg);
                                }
                            }
                        }
                        if (err.children && err.children.length > 0) {
                            result.push(...extractErrors(err.children));
                        }
                    }
                    return result;
                };

                const errorMessages = extractErrors(errors);
                const firstMessage = errorMessages[0] || '请求参数校验不合法';
                Logger.warn(`⚠️ [参数校验拦截] 发现 ${errorMessages.length} 处参数不合法: ${errorMessages.join('; ')}`);
                return new BadRequestException(firstMessage);
            },
        }),
    );
    // 设置全局守卫
    const reflector = app.get(Reflector);
    const redisService = app.get(RedisService);
    app.useGlobalGuards(new JwtAuthGuard(reflector, redisService));
    // 凡是“失败/报错”的请求，全走这里包装成规范的错误提示
    app.useGlobalFilters(new HttpExceptionFilter());

    const port = configService.get<number>('PORT', 3001);
    const host = configService.get<string>('HOST', '0.0.0.0');

    // await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
    const httpServer = await app.listen(port, host);
    // 放宽 HTTP 服务器请求超时至 30 分钟，防止大数据集分片或目录上传被 Node 默认 5 分钟超时强断
    if (httpServer && typeof httpServer.requestTimeout === 'number') {
        httpServer.requestTimeout = 30 * 60 * 1000;
    }
    if (httpServer && typeof httpServer.headersTimeout === 'number') {
        httpServer.headersTimeout = 60 * 1000;
    }
    console.log(`🚀 [NestJS] 服务已成功启动: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/api`);
    console.log('NODE_ENV =', process.env.NODE_ENV);
    console.log('DB_PASSWORD =', process.env.DB_PASSWORD);
}
bootstrap();
