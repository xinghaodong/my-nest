import { IsOptional, IsString, IsArray, IsBoolean } from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

/**
 * 内部用户列表查询过滤 DTO
 * 继承通用分页基类，扩展用户特有模糊与精确过滤字段
 */
export class QueryInternaluserDto extends PaginationQueryDto {
    /** 账号模糊查询 */
    @IsOptional()
    @IsString()
    username?: string;

    /** 姓名模糊查询 */
    @IsOptional()
    @IsString()
    name?: string;

    /** 邮箱模糊查询 */
    @IsOptional()
    @IsString()
    email?: string;

    /** 所属机构 ID 匹配 */
    @IsOptional()
    @Type(() => Number)
    organid?: number;

    /** 是否包含所有下级组织成员（仅在传入 organid 时生效，使用 raw obj 规避隐式 Boolean('false')=true 陷阱） */
    @IsOptional()
    @Transform(({ obj, key }) => {
        const raw = obj?.[key];
        return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })
    @IsBoolean()
    includeChildren?: boolean;

    /** 角色筛选 (统一契约：roles，支持数字数组或逗号分隔) */
    @IsOptional()
    @Transform(({ value }) => {
        if (!value) return undefined;
        if (Array.isArray(value)) return value.map(v => Number(v)).filter(n => !isNaN(n));
        if (typeof value === 'string') {
            return value
                .split(',')
                .map(v => Number(v.trim()))
                .filter(n => !isNaN(n));
        }
        if (typeof value === 'number') return [value];
        return value;
    })
    @IsArray()
    roles?: number[];
}

