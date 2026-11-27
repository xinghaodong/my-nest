import { Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

export const DICT_TYPE_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/;

export class QueryDictTypeDto extends PaginationQueryDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageNum?: number;

    @IsOptional()
    @IsString()
    dictName?: string;

    @IsOptional()
    @IsString()
    dictType?: string;

    @IsOptional()
    @IsString()
    status?: string;
}

export class CreateDictTypeDto {
    @IsString()
    @IsNotEmpty({ message: '字典名称不能为空' })
    @MaxLength(100)
    dictName: string;

    @IsString()
    @IsNotEmpty({ message: '字典编码不能为空' })
    @Matches(DICT_TYPE_REGEX, { message: '字典编码须以字母开头，仅支持字母、数字、下划线和中划线' })
    dictType: string;

    @IsOptional()
    @IsString()
    status?: string;

    @IsOptional()
    @IsString()
    @MaxLength(500)
    remark?: string;
}

export class UpdateDictTypeDto {
    @Type(() => Number)
    @IsInt()
    @Min(1)
    id: number;

    @IsOptional()
    @IsString()
    @MaxLength(100)
    dictName?: string;

    @IsOptional()
    @IsString()
    @Matches(DICT_TYPE_REGEX, { message: '字典编码须以字母开头，仅支持字母、数字、下划线和中划线' })
    dictType?: string;

    @IsOptional()
    @IsString()
    status?: string;

    @IsOptional()
    @IsString()
    @MaxLength(500)
    remark?: string;
}

export class QueryDictDataDto extends PaginationQueryDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageNum?: number;

    @IsOptional()
    @IsString()
    dictType?: string;

    @IsOptional()
    @IsString()
    dictLabel?: string;

    @IsOptional()
    @IsString()
    status?: string;
}

export class CreateDictDataDto {
    @IsString()
    @IsNotEmpty({ message: '字典编码不能为空' })
    @Matches(DICT_TYPE_REGEX, { message: '字典编码格式不合法' })
    dictType: string;

    @IsString()
    @IsNotEmpty({ message: '字典标签不能为空' })
    @MaxLength(100)
    dictLabel: string;

    @IsString()
    @IsNotEmpty({ message: '字典键值不能为空' })
    @MaxLength(100)
    dictValue: string;

    @IsOptional()
    @IsIn(['primary', 'success', 'warning', 'danger', 'info', ''])
    tagType?: string;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(0)
    sort?: number;

    @IsOptional()
    @IsString()
    status?: string;

    @IsOptional()
    @IsString()
    isDefault?: string;

    @IsOptional()
    @IsString()
    @MaxLength(500)
    remark?: string;
}

export class UpdateDictDataDto {
    @Type(() => Number)
    @IsInt()
    @Min(1)
    id: number;

    @IsOptional()
    @IsString()
    @MaxLength(100)
    dictLabel?: string;

    @IsOptional()
    @IsString()
    @MaxLength(100)
    dictValue?: string;

    @IsOptional()
    @IsIn(['primary', 'success', 'warning', 'danger', 'info', ''])
    tagType?: string;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(0)
    sort?: number;

    @IsOptional()
    @IsString()
    status?: string;

    @IsOptional()
    @IsString()
    isDefault?: string;

    @IsOptional()
    @IsString()
    @MaxLength(500)
    remark?: string;
}

export class BatchDictTypesDto {
    @IsArray()
    dictTypes: string[];
}
