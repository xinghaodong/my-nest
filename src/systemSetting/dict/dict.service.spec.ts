jest.mock('../../menus/menus.service', () => ({ MenusService: class {} }));
jest.mock('../../menus/entities/menu.entity', () => ({ Menu: class {} }));

import { BadRequestException } from '@nestjs/common';
import { DictService } from './dict.service';
import { SysDictType } from './entities/dict-type.entity';
import { SysDictData } from './entities/dict-data.entity';

describe('DictService', () => {
    it('rejects duplicate dictType on createType', async () => {
        const service = new DictService(
            { findOne: jest.fn().mockResolvedValue({ id: 1, dictType: 'sys_yes_no' }) } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );

        await expect(
            service.createType({ dictName: '是否', dictType: 'sys_yes_no' }),
        ).rejects.toThrow(BadRequestException);
    });

    it('cascades dictType rename to SysDictData inside transaction on updateType', async () => {
        const updateCalls: any[] = [];
        const mockManager = {
            save: jest.fn(async (_entity, item) => item),
            update: jest.fn(async (entity, cond, patch) => updateCalls.push({ entity, cond, patch })),
        };
        const service = new DictService(
            {
                findOne: jest
                    .fn()
                    .mockResolvedValueOnce({ id: 3, dictName: '优先级', dictType: 'old_priority', status: '1' })
                    .mockResolvedValueOnce(null),
            } as any,
            {} as any,
            {} as any,
            {} as any,
            { transaction: jest.fn(cb => cb(mockManager)) } as any,
        );

        const updated = await service.updateType({ id: 3, dictType: 'new_priority', dictName: '任务优先级' });
        expect(updated.dictType).toBe('new_priority');
        expect(updateCalls).toEqual([
            { entity: SysDictData, cond: { dictType: 'old_priority' }, patch: { dictType: 'new_priority' } },
        ]);
    });

    it('returns empty options when dictType is disabled and formats enabled items cleanly', async () => {
        const disabledService = new DictService(
            { findOne: jest.fn().mockResolvedValue({ id: 1, dictType: 'sys_status', status: '0' }) } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );
        expect(await disabledService.getDataByType('sys_status')).toEqual([]);

        const enabledService = new DictService(
            {
                findOne: jest.fn().mockResolvedValue({ id: 1, dictType: 'sys_priority', status: '1' }),
                find: jest.fn().mockResolvedValue([{ id: 1, dictType: 'sys_priority', status: '1' }]),
            } as any,
            {
                find: jest.fn().mockResolvedValue([
                    { id: 11, dictType: 'sys_priority', dictLabel: '高', dictValue: 'high', tagType: 'danger', isDefault: '0' },
                    { id: 12, dictType: 'sys_priority', dictLabel: '低', dictValue: 'low', tagType: 'info', isDefault: '1' },
                ]),
            } as any,
            {} as any,
            {} as any,
            {} as any,
        );

        const single = await enabledService.getDataByType('sys_priority');
        expect(single).toHaveLength(2);
        expect(single[0]).toMatchObject({ label: '高', value: 'high', tagType: 'danger' });

        const batch = await enabledService.getBatchDataByTypes(['sys_priority', 'missing_dict']);
        expect(batch.sys_priority).toHaveLength(2);
        expect(batch.missing_dict).toEqual([]);
        expect(SysDictType).toBeDefined();
    });

    it('handles null remark and empty tagType safely on updateData', async () => {
        const savedRows: any[] = [];
        const service = new DictService(
            {} as any,
            {
                findOne: jest.fn().mockResolvedValue({
                    id: 10,
                    dictType: 'type_leave',
                    dictLabel: '婚假',
                    dictValue: '3',
                    tagType: 'warning',
                    remark: null,
                }),
                save: jest.fn(async row => {
                    savedRows.push(row);
                    return row;
                }),
            } as any,
            {} as any,
            {} as any,
            {} as any,
        );

        const updated = await service.updateData({
            id: 10,
            dictLabel: '婚假',
            dictValue: '3',
            tagType: '',
            sort: 3,
            status: '1',
            remark: null as any,
        });

        expect(updated.remark).toBe('');
        expect(updated.tagType).toBeNull();
        expect(savedRows).toHaveLength(1);
    });
});
