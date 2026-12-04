import { IsIn, IsOptional, IsString } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class QueryNotificationDto extends PaginationQueryDto {
    @IsOptional()
    @IsIn(['all', 'unread', 'read'])
    readFilter?: 'all' | 'unread' | 'read';

    @IsOptional()
    @IsString()
    type?: string;
}
