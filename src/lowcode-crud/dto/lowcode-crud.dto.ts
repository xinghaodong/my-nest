import { Type } from 'class-transformer';
import {
    IsArray,
    IsBoolean,
    IsInt,
    IsNotEmpty,
    IsObject,
    IsOptional,
    IsString,
    Matches,
    MaxLength,
    Min,
} from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { FieldMetadata, PAGE_CODE_REGEX } from '../interfaces/field-metadata.interface';

export class GenerateCrudDto {
    @IsString({ message: '业务描述 prompt 必须为字符串' })
    @IsNotEmpty({ message: '请输入业务模块描述' })
    @MaxLength(2000, { message: '业务描述不能超过 2000 个字符' })
    prompt: string;

    @IsOptional()
    @IsString()
    existingCode?: string;

    @IsOptional()
    @Type(() => Object)
    @IsArray()
    currentFieldsIr?: FieldMetadata[];

    @IsOptional()
    @IsString()
    currentName?: string;

    @IsOptional()
    @IsString()
    currentDescription?: string;
}

export class SaveCrudPageDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    id?: number;

    @IsString({ message: '页面编码必须为字符串' })
    @IsNotEmpty({ message: '页面编码不能为空' })
    @Matches(PAGE_CODE_REGEX, { message: '页面编码必须以字母开头，仅允许字母、数字、下划线和中划线' })
    code: string;

    @IsString({ message: '页面名称必须为字符串' })
    @IsNotEmpty({ message: '页面名称不能为空' })
    @MaxLength(200)
    name: string;

    @IsOptional()
    @IsString()
    description?: string;

    @Type(() => Object)
    @IsArray({ message: 'fieldsIr 必须为字段定义数组' })
    @IsNotEmpty({ message: 'fieldsIr 不能为空' })
    fieldsIr: FieldMetadata[];

    @IsOptional()
    @IsObject()
    tableConfig?: Record<string, any>;

    @IsOptional()
    @Type(() => Object)
    @IsArray()
    formSchema?: any[];

    @IsOptional()
    @IsObject()
    uiConfig?: Record<string, any>;

    @IsOptional()
    @IsString()
    status?: string;

    @IsOptional()
    @IsBoolean()
    overwrite?: boolean;
}

export class QueryCrudPageDto extends PaginationQueryDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageNum?: number;

    @IsOptional()
    @IsString()
    status?: string;
}

export class DeleteCrudPageDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    id?: number;

    @IsOptional()
    @IsString()
    code?: string;
}

export class PublishMenuDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;

    @IsOptional()
    @IsString()
    name?: string;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    parentId?: number | null;

    @IsOptional()
    @IsString()
    icon?: string;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(0)
    sorts?: number;

    @IsOptional()
    @Type(() => Number)
    @IsArray()
    roleIds?: number[];
}

export class QueryRecordsDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    page?: number;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageNum?: number;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageSize?: number;

    @IsOptional()
    @IsString()
    keyword?: string;

    @IsOptional()
    @IsObject()
    filters?: Record<string, any>;

    @IsOptional()
    @IsString()
    sortField?: string;

    @IsOptional()
    @IsString()
    sortOrder?: 'ASC' | 'DESC' | 'asc' | 'desc';

    // Allow additional flat filter keys (validated strictly against CrudPage.fieldsIr whitelist in service)
    [key: string]: any;
}

export class RecordDetailDto {
    @Type(() => Number)
    @IsInt({ message: 'id 必须为整数' })
    @Min(1)
    id: number;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;
}

export class StartRecordApprovalDto {
    @Type(() => Number)
    @IsInt({ message: 'id 必须为整数' })
    @Min(1)
    id: number;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    workflowId?: number;
}

export class ConvertFormDesignDto {
    @Type(() => Number)
    @IsInt({ message: 'formDesignId 必须为整数' })
    @Min(1)
    formDesignId: number;

    @IsOptional()
    @IsString()
    @Matches(PAGE_CODE_REGEX, { message: '页面编码必须以字母开头，仅允许字母、数字、下划线和中划线' })
    code?: string;

    @IsOptional()
    @IsString()
    @MaxLength(200)
    name?: string;
}

export class CreateRecordDto {
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;

    @IsObject({ message: 'data 必须为对象' })
    @IsNotEmpty({ message: 'data 不能为空' })
    data: Record<string, any>;
}

export class UpdateRecordDto {
    @Type(() => Number)
    @IsInt({ message: 'id 必须为整数' })
    @Min(1)
    id: number;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;

    @IsObject({ message: 'data 必须为对象' })
    @IsNotEmpty({ message: 'data 不能为空' })
    data: Record<string, any>;
}

export class DeleteRecordDto {
    @Type(() => Number)
    @IsInt({ message: 'id 必须为整数' })
    @Min(1)
    id: number;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;
}

export class BatchDeleteRecordDto {
    @Type(() => Number)
    @IsArray({ message: 'ids 必须为数组' })
    @IsNotEmpty({ message: 'ids 不能为空' })
    ids: number[];

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    pageId?: number;

    @IsOptional()
    @IsString()
    pageCode?: string;
}
