import { Module } from '@nestjs/common';
import { LogicFlowService } from './logic-flow.service';
import { LogicFlowController } from './logic-flow.controller';
import { LogicFlowApproverResolver } from './logic-flow-approver.resolver';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LogicFlow } from './entities/logic-flow.entity';
import { ApprovalInstance } from './entities/approval-instance.entity';
import { FormDesign } from '../form-design/entities/form-design.entity';
import { Menu } from '../menus/entities/menu.entity';
import { InternalusersModule } from '../internalusers/internalusers.module';
import { AgentFlowModule } from '../agent-flow/agent-flow.module';

@Module({
    imports: [TypeOrmModule.forFeature([LogicFlow, ApprovalInstance, FormDesign, Menu]), InternalusersModule, AgentFlowModule],
    controllers: [LogicFlowController],
    providers: [LogicFlowService, LogicFlowApproverResolver],
    exports: [LogicFlowService],
})
export class LogicFlowModule {}
