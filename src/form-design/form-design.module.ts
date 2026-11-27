import { Module } from '@nestjs/common';
import { FormDesignService } from './form-design.service';
import { FormDesignController } from './form-design.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FormDesign } from './entities/form-design.entity';
import { CrudPage } from '../lowcode-crud/entities/crud-page.entity';
import { Menu } from '../menus/entities/menu.entity';

@Module({
    imports: [TypeOrmModule.forFeature([FormDesign, CrudPage, Menu])],
    controllers: [FormDesignController],
    providers: [FormDesignService],
    // exports: [FormDesignService],
})
export class FormDesignModule {}
