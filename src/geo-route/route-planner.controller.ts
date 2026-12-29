import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import { Response } from 'express';
import { CachePlaceDto, ExportKmzDto, PlanRouteDto, ValidateRouteDto } from './dto/route-plan.dto';
import { RoutePlannerService } from './route-planner.service';

@Controller('route')
export class RoutePlannerController {
    constructor(private readonly routePlannerService: RoutePlannerService) {}

    /**
     * 确定性航线规划（动态走廊 + 3D 膨胀网格 A* + 贴路折扣 + DP 防穿障 + DEM 剖面 + 全维度校验）
     */
    @Post('plan')
    plan(@Body() dto: PlanRouteDto) {
        return this.routePlannerService.planRoute(dto);
    }

    /**
     * 航点微调后的服务端强制复核校验
     */
    @Post('validate')
    validate(@Body() dto: ValidateRouteDto) {
        return this.routePlannerService.validateExistingRoute(dto);
    }

    /**
     * 导出 DJI Matrice 4TD 标准 WPML 1.0.6 (.kmz)
     * 服务端强制复核，未通过校验直接返回 HTTP 400
     */
    @Post('export-kmz')
    async exportKmz(@Body() dto: ExportKmzDto, @Res() res: Response) {
        const out = await this.routePlannerService.exportKmz(dto);
        const encoded = encodeURIComponent(out.fileName);
        res.setHeader('Content-Type', 'application/vnd.google-earth.kmz');
        res.setHeader('Content-Disposition', `attachment; filename="route.kmz"; filename*=UTF-8''${encoded}`);
        res.setHeader('X-Route-Filename', encoded);
        res.setHeader('X-Route-Simulated', String(out.isSimulated));
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Route-Filename, X-Route-Simulated');
        res.send(out.buffer);
    }

    /**
     * 地点库检索（常用起降点 + OSM 地标）
     */
    @Get('places')
    searchPlaces(
        @Query('keyword') keyword?: string,
        @Query('type') type?: string,
        @Query('limit') limit?: string,
    ) {
        return this.routePlannerService.searchPlaces(keyword, type, limit ? Number(limit) : 50);
    }

    /**
     * 缓存天地图太原 POI 到本地 PostGIS places 表（太原 bbox 校验 + 500m 同名幂等去重 + DEM PointZ）
     */
    @Post('places/cache')
    cachePlace(@Body() dto: CachePlaceDto) {
        return this.routePlannerService.cachePlace(dto);
    }

    /**
     * 路网名称检索（供「沿某条路飞」参数选择）
     */
    @Get('roads')
    searchRoads(@Query('keyword') keyword?: string, @Query('limit') limit?: string) {
        return this.routePlannerService.searchRoads(keyword, limit ? Number(limit) : 40);
    }
}
