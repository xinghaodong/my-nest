import {
    BadRequestException,
    Body,
    Controller,
    Post,
    Query,
    UploadedFile,
    UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { RouteChatDto } from './dto/route-chat.dto';
import { RouteChatService } from './route-chat.service';
import { RouteSttService } from './route-stt.service';

@Controller('route')
export class RouteChatController {
    constructor(
        private readonly routeChatService: RouteChatService,
        private readonly routeSttService: RouteSttService,
    ) {}

    /**
     * AI 自然语言航线规划对话接口（意图提取 -> 参数追问/地名消歧 -> 确定性规划）
     */
    @Post('chat')
    chat(@Body() dto: RouteChatDto) {
        return this.routeChatService.chat(dto);
    }

    /**
     * 航线 AI 语音转文字代理（内存直传不落盘，支持 siliconflow / zhipu / local 自动切换与兜底）
     */
    @Post('stt')
    @UseInterceptors(
        FileInterceptor('file', {
            storage: memoryStorage(),
            limits: { fileSize: 15 * 1024 * 1024 },
        }),
    )
    transcribe(
        @UploadedFile() file?: Express.Multer.File,
        @Body('provider') bodyProvider?: string,
        @Query('provider') queryProvider?: string,
    ) {
        if (!file?.buffer) {
            throw new BadRequestException('请上传音频文件（字段名：file）');
        }
        return this.routeSttService.transcribe({
            buffer: file.buffer,
            originalname: file.originalname,
            mimetype: file.mimetype,
            provider: bodyProvider || queryProvider,
        });
    }
}
