import { Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { GEO_CONNECTION_NAME, GEO_DATA_SOURCE } from './geo-route.constants';
import { GeoRouteController } from './geo-route.controller';
import { GeoRouteService } from './geo-route.service';
import { RoutePlannerController } from './route-planner.controller';
import { RoutePlannerService } from './route-planner.service';
import { RouteChatController } from './route-chat.controller';
import { RouteChatService } from './route-chat.service';
import { RouteSttService } from './route-stt.service';
import { NoFlyZoneGeo } from './entities/no-fly-zone.geo-entity';
import { ObstacleGeo } from './entities/obstacle.geo-entity';
import { RoadGeo } from './entities/road.geo-entity';
import { PlaceGeo } from './entities/place.geo-entity';
import { CorridorGeo } from './entities/corridor.geo-entity';

const geoEntities = [NoFlyZoneGeo, ObstacleGeo, RoadGeo, PlaceGeo, CorridorGeo];

@Module({
    imports: [ConfigModule],
    controllers: [GeoRouteController, RoutePlannerController, RouteChatController],
    providers: [
        {
            provide: GEO_DATA_SOURCE,
            inject: [ConfigService],
            useFactory: async (configService: ConfigService): Promise<DataSource | null> => {
                const logger = new Logger('GeoDataSource');
                const enabledRaw = String(configService.get('PG_ENABLED', 'false')).trim().toLowerCase();
                const password = configService.get<string>('PG_PASSWORD', '');

                if (enabledRaw !== 'true' && enabledRaw !== '1') {
                    logger.log('PostGIS (geo) 数据源未启用（PG_ENABLED != true），跳过初始化');
                    return null;
                }

                if (!password) {
                    logger.warn('PostGIS (geo) 数据源缺少 PG_PASSWORD，已跳过初始化（不影响默认 MySQL 服务）');
                    return null;
                }

                const host = configService.get<string>('PG_HOST', '127.0.0.1');
                const port = Number(configService.get<number>('PG_PORT', 5432));
                const username = configService.get<string>('PG_USERNAME', 'postgres');
                const database = configService.get<string>('PG_DATABASE', 'ai_route');

                const ds = new DataSource({
                    name: GEO_CONNECTION_NAME,
                    type: 'postgres',
                    host,
                    port,
                    username,
                    password,
                    database,
                    entities: geoEntities,
                    // 空间表由 src/geo-route/sql/001_init_postgis.sql 管理，避免 synchronize 破坏几何子类型与生成列
                    synchronize: false,
                });

                try {
                    await ds.initialize();
                    logger.log(`✅ PostGIS (geo) 数据源已连接: ${host}:${port}/${database}`);
                    return ds;
                } catch (err: any) {
                    logger.error(`❌ PostGIS (geo) 数据源连接失败（不影响默认 MySQL 服务）: ${err?.message || err}`);
                    return null;
                }
            },
        },
        GeoRouteService,
        RoutePlannerService,
        RouteChatService,
        RouteSttService,
    ],
    exports: [GEO_DATA_SOURCE, GeoRouteService, RoutePlannerService, RouteChatService, RouteSttService],
})
export class GeoRouteModule {}
