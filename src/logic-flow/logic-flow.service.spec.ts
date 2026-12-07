jest.mock('../form-design/entities/form-design.entity', () => ({ FormDesign: class FormDesign {} }));
jest.mock('./entities/approval-instance.entity', () => ({ ApprovalInstance: class ApprovalInstance {} }));
jest.mock('./entities/logic-flow.entity', () => ({ LogicFlow: class LogicFlow {} }));
jest.mock('../menus/entities/menu.entity', () => ({ Menu: class Menu {} }));
jest.mock('../internalusers/entities/internaluser.entity', () => ({ InternalUser: class InternalUser {} }));
jest.mock('../role/entities/role.entity', () => ({ Role: class Role {} }));
jest.mock('../systemSetting/org-management/entities/org-management.entity', () => ({ OrgManagement: class OrgManagement {} }));
jest.mock('../internalusers/internalusers.service', () => ({ InternalusersService: class InternalusersService {} }));
jest.mock('../agent-flow/agent-flow.service', () => ({ AgentFlowService: class AgentFlowService {} }));
jest.mock('../notification/notification.service', () => ({ NotificationService: class NotificationService {} }));
jest.mock('../common/redis/redis.service', () => ({ RedisService: class RedisService {} }));

import { LogicFlowService } from './logic-flow.service';

describe('LogicFlowService - getWorkbenchSummary', () => {
    const createMockQb = (overrides: Record<string, jest.Mock> = {}) => {
        const qb: any = {
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn().mockReturnThis(),
            select: jest.fn().mockReturnThis(),
            skip: jest.fn().mockReturnThis(),
            take: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
            getCount: jest.fn().mockResolvedValue(0),
            getRawMany: jest.fn().mockResolvedValue([]),
            ...overrides,
        };
        return qb;
    };

    it('returns zeroed summary for invalid userId without hitting repository', async () => {
        const instanceRepo = { createQueryBuilder: jest.fn() } as any;
        const service = new LogicFlowService({} as any, {} as any, instanceRepo);

        const res = await service.getWorkbenchSummary(0);

        expect(res).toEqual({
            todoCount: 0,
            hitlPendingCount: 0,
            inProgressInitiatedCount: 0,
            doneCount: 0,
            recentTodos: [],
        });
        expect(instanceRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('aggregates todo/hitl/inProgress/done counts and attaches isSuspended flags to recentTodos', async () => {
        const todoRows = [
            {
                id: 101,
                title: '报销审批单 - 超标特批',
                status: '1',
                currentApproverId: 7,
                approvalMode: 'or',
                currentApprovers: [{ userId: 7, status: 'pending' }],
            },
            {
                id: 102,
                title: '已处理会签单（需被过滤）',
                status: '1',
                currentApproverId: 8,
                approvalMode: 'and',
                currentApprovers: [
                    { userId: 7, status: 'approved' },
                    { userId: 8, status: 'pending' },
                ],
            },
            {
                id: 103,
                title: '常规请假单',
                status: '1',
                currentApproverId: 7,
                currentApprovers: null,
            },
        ];

        const todoListQb = createMockQb({
            getManyAndCount: jest.fn().mockResolvedValue([todoRows, 4]),
        });
        const hitlCountQb = createMockQb({
            getCount: jest.fn().mockResolvedValue(1),
        });
        const inProgressQb = createMockQb({
            getCount: jest.fn().mockResolvedValue(3),
        });
        const doneCountQb = createMockQb({
            getCount: jest.fn().mockResolvedValue(9),
        });
        const suspendedFlagQb = createMockQb({
            getRawMany: jest.fn().mockResolvedValue([{ id: 101 }]),
        });

        const instanceRepo = {
            createQueryBuilder: jest
                .fn()
                .mockReturnValueOnce(todoListQb)
                .mockReturnValueOnce(hitlCountQb)
                .mockReturnValueOnce(inProgressQb)
                .mockReturnValueOnce(doneCountQb)
                .mockReturnValueOnce(suspendedFlagQb),
        } as any;

        const service = new LogicFlowService({} as any, {} as any, instanceRepo);
        const res = await service.getWorkbenchSummary(7, 5);

        expect(res.todoCount).toBe(4);
        expect(res.hitlPendingCount).toBe(1);
        expect(res.inProgressInitiatedCount).toBe(3);
        expect(res.doneCount).toBe(9);
        expect(res.recentTodos).toHaveLength(2);
        expect(res.recentTodos[0]).toMatchObject({ id: 101, isSuspended: true });
        expect(res.recentTodos[1]).toMatchObject({ id: 103, isSuspended: false });
        expect(todoListQb.take).toHaveBeenCalledWith(5);
    });
});
