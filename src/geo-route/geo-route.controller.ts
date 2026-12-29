import { Controller, Get, Query } from '@nestjs/common';
import { GeoRouteService } from './geo-route.service';

@Controller('geo')
export class GeoRouteController {
    constructor(private readonly geoRouteService: GeoRouteService) {}

    /**
     * PostGIS 空间数据源健康检查与各表记录统计
     */
    @Get('health')
    getHealth() {
        return this.geoRouteService.getHealth();
    }

    /**
     * 获取前端 Cesium 展示用的空间图层 GeoJSON (WGS84 / EPSG:4326)
     * 示例: GET /api/geo/layers?types=no_fly_zones,obstacles,roads,places
     */
    @Get('layers')
    getLayers(@Query('types') types?: string, @Query('simplify') simplify?: string) {
        const tol = simplify !== undefined ? Number(simplify) : undefined;
        return this.geoRouteService.getLayers(types, tol);
    }
}
