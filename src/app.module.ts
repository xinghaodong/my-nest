import { MiddlewareConsumer, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { InternalusersModule } from './internalusers/internalusers.module';
import { FilelistModule } from './filelist/filelist.module';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';

// import { MulterModule } from '@nestjs/platform-express';
// import { diskStorage } from 'multer';
// import { extname } from 'path';
import { MenusModule } from './menus/menus.module';
import { RoleModule } from './role/role.module';
import { DateFormatMiddleware } from './common/middleware/formattingTime';
import { AuthModule } from './auth/auth.module';
import { OrgManagementModule } from './systemSetting/org-management/org-management.module';
import { AiModule } from './ai-com/ai-com.module';
import { CesiumModule } from './cesium/cesium.module';
import { VideoModule } from './video/video.module';
import { LogicFlowModule } from './logic-flow/logic-flow.module';
import { FormDesignModule } from './form-design/form-design.module';
import { FundEstimateModule } from './fund-estimate/fund-estimate.module';
import { AgentFlowModule } from './agent-flow/agent-flow.module';
import { RedisModule } from './common/redis/redis.module';
import { DataScopeModule } from './common/data-scope/data-scope.module';
import { SseModule } from './common/sse/sse.module';
import { NotificationModule } from './notification/notification.module';
import { ReconstructionModule } from './reconstruction/reconstruction.module';
import { LowcodeCrudModule } from './lowcode-crud/lowcode-crud.module';
import { DictModule } from './systemSetting/dict/dict.module';
import { AuditLogModule } from './audit-log/audit-log.module';
import { AuditLogInterceptor } from './audit-log/audit-log.interceptor';
import { GeoRouteModule } from './geo-route/geo-route.module';

@Module({
    imports: [
        RedisModule,
        DataScopeModule,
        SseModule,
        NotificationModule,
        ConfigModule.forRoot({
            isGlobal: true, // 使 ConfigModule 在整个应用程序中可用
            envFilePath: `.env.${process.env.NODE_ENV || 'development'}`, // 自动加载对应环境的 .env 文件
        }),
        ServeStaticModule.forRoot({
            rootPath: join(process.cwd(), 'uploads'), // 始终指向项目根目录下的真实 uploads 附件目录
            serveRoot: '/api/uploads', // 对外暴露的路径前缀
            exclude: ['/api/uploads/(.*)'], // 纯文件存储服务，禁用 SPA 模式下的 index.html 回退
            serveStaticOptions: {
                index: false, // 附件目录禁用默认寻找 index.html，杜绝 ENOENT 异常
            },
        }),
        // MulterModule.register({
        //     storage: diskStorage({
        //         destination: './uploads', // 指定存储目录
        //         filename: (req, file, callback) => {
        //             const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
        //             const ext = extname(file.originalname);
        //             callback(null, `${file.fieldname}-${uniqueSuffix}${ext}`);
        //         },
        //     }),
        // }),
        TypeOrmModule.forRootAsync({
            imports: [ConfigModule], // 确保 ConfigModule 被导入
            inject: [ConfigService],
            useFactory: async (configService: ConfigService) => {
                const dbType = String(configService.get<string>('DB_TYPE', 'postgres')).trim().toLowerCase();
                if (dbType === 'mysql') {
                    return {
                        type: 'mysql' as const,
                        entities: [__dirname + '/**/*.entity{.ts,.js}'],
                        host: configService.get<string>('DB_HOST'),
                        port: Number(configService.get<string>('DB_PORT', '3306')),
                        username: configService.get<string>('DB_USERNAME'),
                        password: configService.get<string>('DB_PASSWORD'),
                        database: configService.get<string>('DB_DATABASE'),
                        synchronize: true,
                    };
                }
                return {
                    type: 'postgres' as const,
                    entities: [__dirname + '/**/*.entity{.ts,.js}'],
                    host: configService.get<string>('PG_HOST') || configService.get<string>('DB_HOST') || '127.0.0.1',
                    port: Number(configService.get<string>('PG_PORT') || configService.get<string>('DB_PORT') || '5432'),
                    username:
                        configService.get<string>('PG_USERNAME') || configService.get<string>('DB_USERNAME') || 'postgres',
                    password: configService.get<string>('PG_PASSWORD') || configService.get<string>('DB_PASSWORD') || '',
                    database:
                        configService.get<string>('PG_DATABASE') || configService.get<string>('DB_DATABASE') || 'ai_route',
                    synchronize: true,
                };
            },
        }),
        InternalusersModule,
        FilelistModule,
        MenusModule,
        RoleModule,
        AuthModule, // 导入 InternalusersModule
        OrgManagementModule,
        AiModule,
        CesiumModule,
        VideoModule,
        LogicFlowModule,
        FormDesignModule,
        FundEstimateModule,
        AgentFlowModule,
        ReconstructionModule,
        LowcodeCrudModule,
        DictModule,
        AuditLogModule,
        GeoRouteModule,
    ],
    controllers: [AppController],
    providers: [
        AppService,
        {
            provide: APP_INTERCEPTOR,
            useClass: AuditLogInterceptor,
        },
    ],
})
export class AppModule {
    constructor(private dataSource: DataSource) {}
    configure(consumer: MiddlewareConsumer) {
        // 应用中间件到所有路由
        consumer.apply(DateFormatMiddleware).forRoutes('*');
    }
}
