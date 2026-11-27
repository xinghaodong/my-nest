import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CrudPage } from './entities/crud-page.entity';
import { CrudRecord } from './entities/crud-record.entity';
import { LowcodeCrudController } from './lowcode-crud.controller';
import { LowcodeCrudService } from './lowcode-crud.service';
import { MenusModule } from '../menus/menus.module';
import { LogicFlowModule } from '../logic-flow/logic-flow.module';
import { Menu } from '../menus/entities/menu.entity';
import { FormDesign } from '../form-design/entities/form-design.entity';
import { ApprovalInstance } from '../logic-flow/entities/approval-instance.entity';

@Module({
    imports: [
        TypeOrmModule.forFeature([CrudPage, CrudRecord, Menu, FormDesign, ApprovalInstance]),
        MenusModule,
        LogicFlowModule,
    ],
    controllers: [LowcodeCrudController],
    providers: [LowcodeCrudService],
    exports: [LowcodeCrudService],
})
export class LowcodeCrudModule {}
