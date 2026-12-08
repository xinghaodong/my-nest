import { Controller, Get, Post, Body, Query, Req, ParseIntPipe } from '@nestjs/common';
import { InternalusersService } from './internalusers.service';
import { CreateInternaluserDto } from './dto/create-internaluser.dto';
import { UpdateInternaluserDto } from './dto/update-internaluser.dto';
import { InternalUser } from './entities/internaluser.entity';

import { QueryInternaluserDto } from './dto/query-internaluser.dto';
import { AuditLog } from '../audit-log/audit-log.decorator';

@Controller('internalusers')
export class InternalusersController {
    constructor(private readonly internalusersService: InternalusersService) {}
    // 分页与多条件高级查询用户
    // @UseGuards(JwtAuthGuard)
    @Get('find')
    async findAll(@Query() query: QueryInternaluserDto) {
        return this.internalusersService.findAll(query);
    }

    // 查询全部用户不分页
    @Get('findAll')
    async findAllNoPage() {
        return this.internalusersService.findAllNoPage();
    }

    // 新增用户
    @AuditLog({ module: '用户管理', action: '新增用户', bizLookup: 'internalUser' })
    @Post('add')
    async create(@Body() createInternaluserDto: CreateInternaluserDto): Promise<InternalUser> {
        return this.internalusersService.create(createInternaluserDto);
    }
    // 删除用户
    @AuditLog({ module: '用户管理', action: '删除用户', bizLookup: 'internalUser' })
    @Post('delete')
    async remove(@Body('id', new ParseIntPipe()) id: number) {
        return this.internalusersService.remove(id);
    }
    // 更新用户
    @AuditLog({ module: '用户管理', action: '修改用户', bizLookup: 'internalUser' })
    @Post('update')
    update(@Body('id', new ParseIntPipe()) id: number, @Body() updateUserDto: UpdateInternaluserDto) {
        return this.internalusersService.update(id, updateUserDto);
    }
    // 用户详情
    @Get('detail')
    findOneAll(@Query('id', new ParseIntPipe()) id: number) {
        return this.internalusersService.findOneAll(id);
    }
    // 修改用户主题
    @Post('updateTheme')
    updateTheme(@Body('id', new ParseIntPipe()) id: number, @Body('theme') theme: string) {
        return this.internalusersService.updateTheme(id, theme);
    }

    // 根据 token 获取用户信息
    @Get('getUserInfo')
    async getUserInfo(@Req() req: any) {
        const id = req.user.userId;
        return await this.internalusersService.findOneAllToken(id);
    }
}
