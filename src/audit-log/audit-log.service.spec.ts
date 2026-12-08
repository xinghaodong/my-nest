jest.mock('../menus/entities/menu.entity', () => ({ Menu: class Menu {} }));
jest.mock('../internalusers/entities/internaluser.entity', () => ({ InternalUser: class InternalUser {} }));
jest.mock('../role/entities/role.entity', () => ({ Role: class Role {} }));

import { BadRequestException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuditLogInterceptor } from './audit-log.interceptor';
import { AuditLogService } from './audit-log.service';
import { buildSanitizedAuditPayload, extractAuditErrorMessage } from './audit-log.utils';

describe('AuditLogModule', () => {
    describe('audit-log.utils', () => {
        it('masks sensitive credentials in request payload', () => {
            const serialized = buildSanitizedAuditPayload({
                body: {
                    username: 'xhd',
                    password: 'secret-password',
                    nested: {
                        refreshToken: 'rt-123',
                        keep: 'ok',
                    },
                },
                query: {},
                params: {},
            });

            expect(serialized).toBeTruthy();
            const parsed = JSON.parse(serialized!);
            expect(parsed.body.username).toBe('xhd');
            expect(parsed.body.password).toBe('***');
            expect(parsed.body.nested.refreshToken).toBe('***');
            expect(parsed.body.nested.keep).toBe('ok');
        });

        it('returns null when request params, query, and body are all empty', () => {
            expect(buildSanitizedAuditPayload({ body: {}, query: {}, params: {} })).toBeNull();
        });
    });

    describe('AuditLogService', () => {
        it('rejects non-admin users when querying audit logs', async () => {
            const auditRepo = { create: jest.fn(), save: jest.fn() } as any;
            const userRepo = {
                findOne: jest.fn().mockResolvedValue({
                    id: 9,
                    username: 'zhangsan',
                    roles: [{ id: 2, name: '普通员工', states: 1 }],
                }),
            } as any;

            const service = new AuditLogService(auditRepo, undefined, userRepo, undefined);
            await expect(service.assertAdminAccess({ userId: 9, username: 'zhangsan' })).rejects.toThrow(
                ForbiddenException,
            );
        });

        it('allows admin users to pass admin access guard', async () => {
            const auditRepo = { create: jest.fn(), save: jest.fn() } as any;
            const userRepo = {
                findOne: jest.fn().mockResolvedValue({
                    id: 1,
                    username: 'xhd',
                    roles: [{ id: 1, name: '超级管理员', states: 2 }],
                }),
            } as any;

            const service = new AuditLogService(auditRepo, undefined, userRepo, undefined);
            await expect(service.assertAdminAccess({ userId: 1, username: 'xhd' })).resolves.toBeUndefined();
        });

        it('enriches action with resolved CrudPage name when crudHint is provided', async () => {
            const savedEntities: any[] = [];
            const auditRepo = {
                create: jest.fn(v => v),
                save: jest.fn(async v => {
                    savedEntities.push(v);
                    return v;
                }),
            } as any;
            const crudPageRepo = {
                findOne: jest.fn().mockResolvedValue({
                    id: 12,
                    code: 'device_inspection',
                    name: '设备巡检管理台账',
                }),
            } as any;

            const service = new AuditLogService(auditRepo, undefined, undefined, undefined, crudPageRepo);
            await service.record({
                operatorId: 1,
                operatorName: 'xhd',
                module: '低代码台账',
                action: '新增台账记录',
                method: 'POST',
                path: '/api/lowcode-crud/records/create',
                targetId: '101',
                status: 'SUCCESS',
                crudHint: { pageCode: 'device_inspection' },
            });

            expect(crudPageRepo.findOne).toHaveBeenCalledWith({
                where: { code: 'device_inspection' },
                select: ['id', 'name', 'code'],
            });
            expect(savedEntities[0].action).toBe('新增台账记录 · 设备巡检管理台账');
        });

        it('enriches action for approvalInstance and org via dataSource registry lookup', async () => {
            const savedEntities: any[] = [];
            const auditRepo = {
                create: jest.fn(v => v),
                save: jest.fn(async v => {
                    savedEntities.push(v);
                    return v;
                }),
            } as any;
            const approvalRepo = {
                findOne: jest.fn().mockResolvedValue({ id: 55, title: '请假申请 - 2026/12/7' }),
            };
            const orgRepo = {
                findOne: jest.fn().mockResolvedValue({ organid: 9, organame: '研发中心' }),
            };
            const dataSource = {
                getRepository: jest.fn((name: string) =>
                    name === 'ApprovalInstance' ? approvalRepo : name === 'OrgManagement' ? orgRepo : null,
                ),
            } as any;

            const service = new AuditLogService(auditRepo, undefined, undefined, undefined, undefined, dataSource);
            await service.record({
                operatorId: 1,
                operatorName: 'xhd',
                module: '流程审批',
                action: '审批处理',
                method: 'POST',
                path: '/api/logic-flow/approve',
                targetId: '55',
                status: 'SUCCESS',
                bizHint: { type: 'approvalInstance', id: 55 },
            });
            await service.record({
                operatorId: 1,
                operatorName: 'xhd',
                module: '组织架构',
                action: '删除组织部门',
                method: 'POST',
                path: '/api/orgManagement/delete',
                targetId: '9',
                status: 'SUCCESS',
                bizHint: { type: 'org', id: 9 },
            });

            expect(savedEntities[0].action).toBe('审批处理 · 请假申请 - 2026/12/7');
            expect(savedEntities[1].action).toBe('删除组织部门 · 研发中心');
        });
    });

    describe('AuditLogInterceptor', () => {
        const createHttpContext = (req: any): ExecutionContext =>
            ({
                getType: () => 'http',
                getHandler: () => (() => undefined),
                getClass: () => class DummyController {},
                switchToHttp: () => ({
                    getRequest: () => req,
                }),
            }) as unknown as ExecutionContext;

        it('passes through directly when @AuditLog metadata is absent', async () => {
            const reflector = {
                getAllAndOverride: jest.fn().mockReturnValue(undefined),
            } as unknown as Reflector;
            const auditService = { record: jest.fn() } as unknown as AuditLogService;
            const interceptor = new AuditLogInterceptor(reflector, auditService);

            const result = await lastValueFrom(
                interceptor.intercept(createHttpContext({ method: 'GET', url: '/api/menus' }), {
                    handle: () => of({ ok: true }),
                }),
            );

            expect(result).toEqual({ ok: true });
            expect(auditService.record).not.toHaveBeenCalled();
        });

        it('records SUCCESS log for login with masked password and extracted user info', async () => {
            const reflector = {
                getAllAndOverride: jest.fn().mockReturnValue({ module: '认证中心', action: '用户登录' }),
            } as unknown as Reflector;
            const recordMock = jest.fn().mockResolvedValue(undefined);
            const auditService = { record: recordMock } as unknown as AuditLogService;
            const interceptor = new AuditLogInterceptor(reflector, auditService);

            const req = {
                method: 'POST',
                originalUrl: '/api/auth/login',
                headers: { 'x-forwarded-for': '10.0.0.8, 127.0.0.1' },
                body: { username: 'xhd', password: 'plain-password' },
                query: {},
                params: {},
            };

            await lastValueFrom(
                interceptor.intercept(createHttpContext(req), {
                    handle: () =>
                        of({
                            code: 200,
                            data: {
                                token: 'jwt',
                                informationObject: { id: 7, username: 'xhd', name: '管理员' },
                            },
                        }),
                }),
            );

            expect(recordMock).toHaveBeenCalledTimes(1);
            const entry = recordMock.mock.calls[0][0];
            expect(entry.status).toBe('SUCCESS');
            expect(entry.operatorId).toBe(7);
            expect(entry.operatorName).toBe('xhd');
            expect(entry.ip).toBe('10.0.0.8');
            expect(entry.module).toBe('认证中心');
            expect(entry.action).toBe('用户登录');
            expect(entry.requestPayload).toContain('"password":"***"');
            expect(entry.requestPayload).not.toContain('plain-password');
        });

        it('records FAIL log and rethrows error when handler throws HttpException', async () => {
            const reflector = {
                getAllAndOverride: jest.fn().mockReturnValue({ module: '资源管理', action: '删除菜单资源' }),
            } as unknown as Reflector;
            const recordMock = jest.fn().mockResolvedValue(undefined);
            const auditService = { record: recordMock } as unknown as AuditLogService;
            const interceptor = new AuditLogInterceptor(reflector, auditService);

            const req = {
                method: 'POST',
                originalUrl: '/api/menus/deletemenu',
                ip: '::ffff:127.0.0.1',
                user: { userId: 1, username: 'xhd' },
                body: { id: 88 },
                query: {},
                params: {},
            };

            const obs$ = interceptor.intercept(createHttpContext(req), {
                handle: () => throwError(() => new BadRequestException('存在子菜单，禁止删除')),
            });

            await expect(lastValueFrom(obs$)).rejects.toThrow('存在子菜单，禁止删除');
            expect(recordMock).toHaveBeenCalledTimes(1);
            const entry = recordMock.mock.calls[0][0];
            expect(entry.status).toBe('FAIL');
            expect(entry.targetId).toBe('88');
            expect(entry.ip).toBe('127.0.0.1');
            expect(entry.errorMessage).toBe(extractAuditErrorMessage(new BadRequestException('存在子菜单，禁止删除')));
        });

        it('pre-resolves crud page name for deletePage when bizLookup is crudPage', async () => {
            const reflector = {
                getAllAndOverride: jest.fn().mockReturnValue({
                    module: '低代码工厂',
                    action: '删除低代码页面',
                    bizLookup: 'crudPage',
                }),
            } as unknown as Reflector;
            const recordMock = jest.fn().mockResolvedValue(undefined);
            const resolveCrudPageLabelMock = jest.fn().mockResolvedValue('设备巡检管理台账');
            const auditService = {
                record: recordMock,
                resolveCrudPageLabel: resolveCrudPageLabelMock,
            } as unknown as AuditLogService;
            const interceptor = new AuditLogInterceptor(reflector, auditService);

            const req = {
                method: 'POST',
                originalUrl: '/api/lowcode-crud/deletePage',
                user: { userId: 1, username: 'xhd' },
                body: { id: 12, code: 'device_inspection' },
                query: {},
                params: {},
            };

            await lastValueFrom(
                interceptor.intercept(createHttpContext(req), {
                    handle: () => of({ deleted: true, id: 12 }),
                }),
            );
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(resolveCrudPageLabelMock).toHaveBeenCalledWith({
                type: 'crudPage',
                label: null,
                id: 12,
                code: 'device_inspection',
            });
            expect(recordMock).toHaveBeenCalledTimes(1);
            expect(recordMock.mock.calls[0][0].bizHint.label).toBe('设备巡检管理台账');
        });
    });
});
