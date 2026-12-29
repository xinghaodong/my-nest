import { Body, Controller, Post } from '@nestjs/common';
import { RouteChatDto } from './dto/route-chat.dto';
import { RouteChatService } from './route-chat.service';

@Controller('route')
export class RouteChatController {
    constructor(private readonly routeChatService: RouteChatService) {}

    /**
     * AI 自然语言航线规划对话接口（意图提取 -> 参数追问/地名消歧 -> 确定性规划）
     */
    @Post('chat')
    chat(@Body() dto: RouteChatDto) {
        return this.routeChatService.chat(dto);
    }
}
