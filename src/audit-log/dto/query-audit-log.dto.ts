import { IsIn, IsOptional, IsString } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class QueryAuditLogDto extends PaginationQueryDto {
    @IsOptional()
    @IsString()
    module?: string;

    @IsOptional()
    @IsString()
    action?: string;

    @IsOptional()
    @IsString()
    operatorName?: string;

    @IsOptional()
    @IsIn(['SUCCESS', 'FAIL'])
    status?: string;

    @IsOptional()
    @IsString()
    method?: string;
}
