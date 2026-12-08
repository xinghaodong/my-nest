import {
    BadRequestException,
    Body,
    Controller,
    Get,
    MessageEvent,
    ParseIntPipe,
    Post,
    Query,
    Req,
    Sse,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { NotificationService } from './notification.service';
import { QueryNotificationDto } from './dto/query-notification.dto';
import { SseService } from '../common/sse/sse.service';

@Controller('notifications')
export class NotificationController {
    constructor(
        private readonly notificationService: NotificationService,
        private readonly sseService: SseService,
    ) {}

    /**
     * 兼容旧路径的用户级 SSE 通道（底层已统一收口至 SseService /api/sse/stream）
     */
    @Sse('stream')
    stream(@Req() req: any): Observable<MessageEvent> {
        const userId = Number(req?.user?.userId);
        if (!Number.isFinite(userId) || userId <= 0) {
            throw new BadRequestException('无法识别当前登录用户');
        }
        return this.sseService.subscribe(userId);
    }

    @Get('list')
    async list(@Req() req: any, @Query() query: QueryNotificationDto) {
        return await this.notificationService.listMyNotifications(Number(req?.user?.userId), query);
    }

    @Get('unread-count')
    async unreadCount(@Req() req: any) {
        const unreadCount = await this.notificationService.getUnreadCount(Number(req?.user?.userId));
        return { unreadCount };
    }

    @Post('read')
    async markAsRead(@Req() req: any, @Body('id', new ParseIntPipe()) id: number) {
        return await this.notificationService.markAsRead(Number(req?.user?.userId), id);
    }

    @Post('read-all')
    async markAllAsRead(@Req() req: any) {
        return await this.notificationService.markAllAsRead(Number(req?.user?.userId));
    }

    @Post('delete')
    async remove(@Req() req: any, @Body('id', new ParseIntPipe()) id: number) {
        return await this.notificationService.removeNotification(Number(req?.user?.userId), id);
    }
}
