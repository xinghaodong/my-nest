import { Controller, Get, Post, Body, ParseIntPipe, Query, Req } from '@nestjs/common';
import { MenusService } from './menus.service';
import { CreateMenuDto } from './dto/create-menu.dto';
import { UpdateMenuDto } from './dto/update-menu.dto';
import { AuditLog } from '../audit-log/audit-log.decorator';

@Controller('menus')
export class MenusController {
    constructor(private readonly menusService: MenusService) {}

    @AuditLog({ module: '资源管理', action: '新增菜单资源', bizLookup: 'menu' })
    @Post('addmenu')
    create(@Body() createMenuDto: CreateMenuDto) {
        return this.menusService.create(createMenuDto);
    }

    @Get()
    findAll(@Req() req: any) {
        return this.menusService.findAll(req);
    }

    // 更新
    @AuditLog({ module: '资源管理', action: '修改菜单资源', bizLookup: 'menu' })
    @Post('/update')
    update(@Body('id', new ParseIntPipe()) id: number, @Body() updateMenuDto: UpdateMenuDto) {
        return this.menusService.update(id, updateMenuDto);
    }

    @AuditLog({ module: '资源管理', action: '删除菜单资源', bizLookup: 'menu' })
    @Post('/deletemenu')
    remove(@Body('id', new ParseIntPipe()) id: number) {
        return this.menusService.remove(id);
    }

    // 详情
    @Get('/detail')
    findOne(@Query('id') id: number) {
        return this.menusService.detail(id);
    }

    // 根据父级ID查询 getMenusByPid
    @Get('/getMenusByPid')
    getMenusByPid(@Query('pid') pid: number | null) {
        return this.menusService.getMenusByPid(pid);
    }

    /**
     * 排序保存
     * @param ids
     * @returns
     */
    @AuditLog({ module: '资源管理', action: '调整菜单排序' })
    @Post('/saveMenuSort')
    saveMenuSort(@Body() ids: Array<number>) {
        return this.menusService.saveMenuSort(ids);
    }
}
