import { BadRequestException, Controller, MessageEvent, Req, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { SseService } from './sse.service';

@Controller('sse')
export class SseController {
    constructor(private readonly sseService: SseService) {}

    /**
     * 全站统一鉴权 SSE 长连接通道（聚合站内信、待办审批、实景三维等后台实时事件）
     */
    @Sse('stream')
    stream(@Req() req: any): Observable<MessageEvent> {
        const userId = Number(req?.user?.userId);
        if (!Number.isFinite(userId) || userId <= 0) {
            throw new BadRequestException('无法识别当前登录用户');
        }
        return this.sseService.subscribe(userId);
    }
}
