import { Type } from 'class-transformer';
import {
    ArrayMaxSize,
    IsArray,
    IsBoolean,
    IsIn,
    IsNotEmpty,
    IsNumber,
    IsObject,
    IsOptional,
    IsString,
    Max,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator';
import { WaypointInputDto } from './route-plan.dto';

export class ChatHistoryItemDto {
    @IsIn(['user', 'assistant'])
    role: 'user' | 'assistant';

    @IsString()
    @MaxLength(2000)
    content: string;
}

export class NamedPointDto {
    @IsNumber()
    @Min(-180)
    @Max(180)
    lon: number;

    @IsNumber()
    @Min(-90)
    @Max(90)
    lat: number;

    @IsOptional()
    @IsString()
    @MaxLength(64)
    name?: string;
}

export class RouteChatValidationSummaryDto {
    @IsOptional()
    @IsNumber()
    @Min(0)
    totalDistanceM?: number;

    @IsOptional()
    @IsNumber()
    @Min(0)
    estimatedTimeSec?: number;

    @IsOptional()
    @IsBoolean()
    passed?: boolean;

    @IsOptional()
    @IsBoolean()
    isSimulated?: boolean;
}

export class RouteChatContextDto {
    @IsOptional()
    @ValidateNested()
    @Type(() => NamedPointDto)
    dock?: NamedPointDto;

    @IsOptional()
    @ValidateNested()
    @Type(() => NamedPointDto)
    to?: NamedPointDto;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(10)
    @ValidateNested({ each: true })
    @Type(() => NamedPointDto)
    viaPoints?: NamedPointDto[];

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(10)
    @IsString({ each: true })
    viaRoads?: string[];

    @IsOptional()
    @IsBoolean()
    returnToHome?: boolean;

    @IsOptional()
    @IsBoolean()
    avoidWarningZones?: boolean;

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
    @Min(1)
    @Max(21)
    speed?: number;

    @IsOptional()
    @IsNumber()
    @Min(10)
    @Max(200)
    safetyMargin?: number;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(150)
    @ValidateNested({ each: true })
    @Type(() => WaypointInputDto)
    currentWaypoints?: WaypointInputDto[];

    @IsOptional()
    @IsString()
    @MaxLength(120)
    savedRouteName?: string;

    @IsOptional()
    @ValidateNested()
    @Type(() => RouteChatValidationSummaryDto)
    validationSummary?: RouteChatValidationSummaryDto;
}

export class ConfirmPlaceSelectionDto {
    @IsIn(['dock', 'target', 'to'])
    role: 'dock' | 'target' | 'to';

    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    query: string;

    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    placeId: string;
}

export class PendingToolCallDto {
    @IsOptional()
    @IsString()
    @MaxLength(64)
    id?: string;

    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    name: string;

    @IsOptional()
    @IsObject()
    arguments?: Record<string, any>;
}

export class RouteChatDto {
    @IsString()
    @IsNotEmpty({ message: '请输入对话指令内容' })
    @MaxLength(1000, { message: '单次指令长度不能超过 1000 字' })
    message: string;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(20)
    @ValidateNested({ each: true })
    @Type(() => ChatHistoryItemDto)
    history?: ChatHistoryItemDto[];

    @IsOptional()
    @ValidateNested()
    @Type(() => RouteChatContextDto)
    context?: RouteChatContextDto;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(15)
    @ValidateNested({ each: true })
    @Type(() => ConfirmPlaceSelectionDto)
    confirmPlaceSelections?: ConfirmPlaceSelectionDto[];

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(6)
    @ValidateNested({ each: true })
    @Type(() => PendingToolCallDto)
    pendingToolCalls?: PendingToolCallDto[];
}
