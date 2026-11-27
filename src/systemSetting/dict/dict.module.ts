import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SysDictType } from './entities/dict-type.entity';
import { SysDictData } from './entities/dict-data.entity';
import { DictService } from './dict.service';
import { DictController } from './dict.controller';
import { Menu } from '../../menus/entities/menu.entity';
import { MenusModule } from '../../menus/menus.module';

@Module({
    imports: [TypeOrmModule.forFeature([SysDictType, SysDictData, Menu]), MenusModule],
    controllers: [DictController],
    providers: [DictService],
    exports: [DictService],
})
export class DictModule {}
