import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, ValidateIf } from 'class-validator';

export class CreateOrgManagementDto {
    organid: number;

    @IsString()
    @IsNotEmpty({ message: '菜单名称不能为空' })
    organame: string;

    @IsString()
    @IsNotEmpty({ message: '组织编码不能为空' })
    orgcode: string;

    @IsOptional()
    @Transform(({ value }) => {
        // 将空字符串转为 null，其他值保持原样
        if (value === '') return null;
        if (value === 0) return null;
        return value;
    })
    @ValidateIf(obj => obj.parentId !== null) // 仅当 parentId 不为 null 时验证
    parentId?: number | null;

    @IsOptional()
    @IsString()
    taxCode?: string;

    @IsOptional()
    @IsString()
    legalEntityName?: string;

    @IsOptional()
    @IsString()
    orgType?: string;

    @IsOptional()
    @Transform(({ value }) => {
        if (value === '' || value === 0 || value === '0' || value === null || value === undefined) return null;
        const num = Number(value);
        return Number.isFinite(num) && num > 0 ? num : null;
    })
    @ValidateIf(obj => obj.leaderUserId !== null && obj.leaderUserId !== undefined)
    @IsInt({ message: '部门负责人ID必须为整数' })
    leaderUserId?: number | null;
}
