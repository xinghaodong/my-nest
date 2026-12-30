import { Transform, Type } from 'class-transformer';
import {
    ArrayMaxSize,
    IsArray,
    IsBoolean,
    IsIn,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsString,
    MaxLength,
    ValidateNested,
} from 'class-validator';
import { WaypointActionDto } from '../../geo-route/dto/route-plan.dto';

export class TargetPointRefDto {
    @IsOptional()
    @IsString()
    @MaxLength(128)
    name?: string;

    @IsNumber()
    lon: number;

    @IsNumber()
    lat: number;
}

export class CreateWaypointDto {
    @IsOptional()
    @IsNumber()
    id?: number;

    @IsOptional()
    @IsNumber()
    seq?: number;

    @IsNumber()
    latitude: number;

    @IsNumber()
    longitude: number;

    @IsNumber()
    height: number;

    @IsOptional()
    @IsNumber()
    aslHeight?: number;

    @IsOptional()
    @IsNumber()
    groundAsl?: number;

    @IsOptional()
    @IsNumber()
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

export class CreateCesiumDto {
    @IsOptional()
    @IsNumber()
    id?: number;

    @IsString()
    @IsNotEmpty({ message: '航线名称不能为空' })
    @MaxLength(120)
    name: string;

    @IsNumber()
    time: number;

    @IsNumber()
    pointNum: number;

    @IsNumber()
    status: number;

    @IsString()
    @IsNotEmpty()
    speed: string;

    @IsString()
    @IsNotEmpty()
    trackmileage: string;

    @IsOptional()
    @IsIn(['RELATIVE', 'ASL'])
    heightMode?: 'RELATIVE' | 'ASL';

    @IsOptional()
    @IsBoolean()
    returnToHome?: boolean;

    @IsOptional()
    @IsNumber()
    cruiseHeight?: number;

    @IsOptional()
    @IsNumber()
    safetyMargin?: number;

    @IsOptional()
    @IsBoolean()
    isSimulated?: boolean;

    @IsOptional()
    @IsBoolean()
    validationPassed?: boolean;

    @IsOptional()
    @IsString()
    @MaxLength(64)
    dataVersion?: string;

    @IsOptional()
    @IsString()
    @MaxLength(128)
    dockName?: string;

    @IsOptional()
    @IsString()
    @MaxLength(128)
    endName?: string;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(10)
    @IsString({ each: true })
    viaRoads?: string[];

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(20)
    @ValidateNested({ each: true })
    @Type(() => TargetPointRefDto)
    targetPoints?: TargetPointRefDto[];

    @IsOptional()
    @IsString()
    @MaxLength(32)
    inputHash?: string;

    @IsOptional()
    @IsNumber()
    actionWaypointCount?: number;

    @Transform(({ value }) => (value ? new Date(value).toLocaleString() : null))
    created_at?: Date;

    @Transform(({ value }) => (value ? new Date(value).toLocaleString() : null))
    updated_at?: Date;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(200)
    @ValidateNested({ each: true })
    @Type(() => CreateWaypointDto)
    tempWaypoints?: CreateWaypointDto[];
}
