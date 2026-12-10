import { Transform, Type } from 'class-transformer';
import { IsOptional, IsString, IsIn, IsBoolean, IsInt, Min, Max } from 'class-validator';

export class CreateTaskDto {
    @IsOptional()
    @IsString()
    name?: string;

    @IsOptional()
    @IsString()
    flightId?: string;

    @IsOptional()
    @IsIn(['cpu', 'gpu', 'auto'])
    engineMode?: string = 'auto';

    @IsOptional()
    @IsIn(['lowest', 'low', 'medium', 'high', 'ultra'])
    quality?: string = 'low'; // 默认低精度（极速预览模式）

    @IsOptional()
    @Transform(({ value }) => {
        if (value === undefined || value === null || value === '') return false;
        if (typeof value === 'boolean') return value;
        return value === 'true' || value === '1';
    })
    @IsBoolean()
    withDem?: boolean = false; // 是否同时生成 DSM/DTM 高程模型

    /** 完整 NodeODM 动态引擎参数（FormData 传 JSON 字符串，JSON 接口传对象） */
    @IsOptional()
    odmOptions?: string | Record<string, any>;

    /** 离线 Quantized-Mesh 地形最大切片缩放层级（可选，默认由 TERRAIN_MAX_ZOOM=21 控制） */
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(15)
    @Max(23)
    terrainMaxZoom?: number;
}
