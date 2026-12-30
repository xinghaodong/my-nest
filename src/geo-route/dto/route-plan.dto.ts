import { Type } from 'class-transformer';
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsIn,
    IsNumber,
    IsOptional,
    IsString,
    Max,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator';

export class LatLonDto {
    @IsNumber()
    @Min(-180)
    @Max(180)
    lon: number;

    @IsNumber()
    @Min(-90)
    @Max(90)
    lat: number;
}

export class WaypointActionDto {
    @IsIn(['rotateYaw', 'gimbalPitch', 'hover', 'takePhoto'])
    type: 'rotateYaw' | 'gimbalPitch' | 'hover' | 'takePhoto';

    @IsOptional()
    @IsNumber()
    @Min(-180)
    @Max(360)
    headingDeg?: number;

    @IsOptional()
    @IsNumber()
    @Min(-90)
    @Max(30)
    pitchDeg?: number;

    @IsOptional()
    @IsNumber()
    @Min(1)
    @Max(600)
    hoverTimeSec?: number;

    @IsOptional()
    @IsString()
    @MaxLength(32)
    fileSuffix?: string;
}

export class WaypointInputDto {
    @IsOptional()
    @IsNumber()
    seq?: number;

    @IsNumber()
    @Min(-180)
    @Max(180)
    lon: number;

    @IsNumber()
    @Min(-90)
    @Max(90)
    lat: number;

    @IsNumber()
    @Min(10)
    @Max(5000)
    altitude: number;

    @IsOptional()
    @IsNumber()
    @Min(-500)
    @Max(9000)
    aslHeight?: number;

    @IsOptional()
    @IsIn(['RELATIVE', 'ASL'])
    heightMode?: 'RELATIVE' | 'ASL';

    @IsOptional()
    @IsNumber()
    @Min(1)
    @Max(21)
    speed?: number;

    @IsOptional()
    @IsNumber()
    heading?: number;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(10)
    @ValidateNested({ each: true })
    @Type(() => WaypointActionDto)
    actions?: WaypointActionDto[];
}

export class PlanRouteDto {
    @ValidateNested()
    @Type(() => LatLonDto)
    from: LatLonDto;

    @IsOptional()
    @ValidateNested()
    @Type(() => LatLonDto)
    to?: LatLonDto;

    @IsOptional()
    @IsBoolean()
    returnToHome?: boolean;

    @IsOptional()
    @IsBoolean()
    avoidWarningZones?: boolean;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(10)
    @ValidateNested({ each: true })
    @Type(() => LatLonDto)
    viaPoints?: LatLonDto[];

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(10)
    @IsString({ each: true })
    viaRoads?: string[];

    @IsOptional()
    @IsNumber()
    @Min(20)
    @Max(4500)
    cruiseHeight?: number;

    @IsOptional()
    @IsIn(['RELATIVE', 'ASL'])
    heightMode?: 'RELATIVE' | 'ASL';

    @IsOptional()
    @IsNumber()
    @Min(10)
    @Max(200)
    safetyMargin?: number;

    @IsOptional()
    @IsNumber()
    @Min(1)
    @Max(21)
    speed?: number;

    @IsOptional()
    @IsNumber()
    @Min(10)
    @Max(40)
    gridStep?: number;
}

export class ValidateRouteDto {
    @IsArray()
    @ArrayMinSize(2)
    @ArrayMaxSize(150)
    @ValidateNested({ each: true })
    @Type(() => WaypointInputDto)
    waypoints: WaypointInputDto[];

    @IsOptional()
    @IsIn(['RELATIVE', 'ASL'])
    heightMode?: 'RELATIVE' | 'ASL';

    @IsOptional()
    @IsNumber()
    @Min(10)
    @Max(200)
    safetyMargin?: number;

    @IsOptional()
    @IsNumber()
    @Min(1)
    @Max(21)
    speed?: number;
}

export class ExportKmzDto extends ValidateRouteDto {
    @IsOptional()
    @IsString()
    @MaxLength(64)
    routeName?: string;
}

export class CachePlaceDto {
    @IsString()
    @MaxLength(120)
    name: string;

    @IsNumber()
    @Min(-180)
    @Max(180)
    lon: number;

    @IsNumber()
    @Min(-90)
    @Max(90)
    lat: number;

    @IsOptional()
    @IsIn(['poi', 'school', 'hospital', 'station', 'landmark', 'takeoff'])
    type?: string;

    @IsOptional()
    @IsIn(['tianditu', 'manual'])
    source?: string;

    @IsOptional()
    @IsString()
    @MaxLength(200)
    address?: string;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(5)
    @IsString({ each: true })
    aliases?: string[];
}
