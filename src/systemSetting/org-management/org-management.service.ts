import { HttpException, HttpStatus, Injectable, Optional } from '@nestjs/common';
import { CreateOrgManagementDto } from './dto/create-org-management.dto';
import { UpdateOrgManagementDto } from './dto/update-org-management.dto';
import { OrgManagement } from './entities/org-management.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { DataScopeService } from '../../common/data-scope/data-scope.service';

@Injectable()
export class OrgManagementService {
    @InjectRepository(OrgManagement)
    private orgManagementRepository: Repository<OrgManagement>;

    constructor(
        @Optional()
        private readonly dataScopeService?: DataScopeService,
    ) {}

    async create(createOrgManagementDto: CreateOrgManagementDto) {
        // 增加判断 如果是组织唯一编码重复了禁止添加
        if (await this.orgManagementRepository.findOne({ where: { orgcode: createOrgManagementDto.orgcode } })) {
            throw new HttpException('组织唯一编码重复', HttpStatus.BAD_REQUEST);
        }
        const saved = await this.orgManagementRepository.save(createOrgManagementDto);
        await this.dataScopeService?.invalidateAllCache();
        return saved;
    }

    /**
     * 批量为组织节点挂载部门负责人摘要信息（id / name / username），避免模块循环依赖与 N+1 查询
     */
    private async attachLeaderUsers(orgs: OrgManagement[]): Promise<void> {
        const leaderIds = Array.from(
            new Set(orgs.map(item => Number(item.leaderUserId)).filter(id => Number.isFinite(id) && id > 0)),
        );
        if (!leaderIds.length) {
            orgs.forEach(item => {
                (item as any).leaderUser = null;
            });
            return;
        }
        const userRepo = this.orgManagementRepository.manager.getRepository('InternalUser');
        const leaders = await userRepo
            .createQueryBuilder('u')
            .select(['u.id', 'u.name', 'u.username'])
            .where('u.id IN (:...leaderIds)', { leaderIds })
            .getMany();
        const leaderMap = new Map<number, { id: number; name: string; username: string }>();
        leaders.forEach((u: any) => {
            leaderMap.set(Number(u.id), { id: Number(u.id), name: u.name, username: u.username });
        });
        orgs.forEach(item => {
            const lid = Number(item.leaderUserId);
            (item as any).leaderUser = Number.isFinite(lid) && lid > 0 ? leaderMap.get(lid) || null : null;
        });
    }

    /**
     * 收集指定组织及其所有下级子孙组织的 organid 列表（含自身）
     */
    async collectDescendantOrgIds(rootOrgId: number): Promise<number[]> {
        const numericRoot = Number(rootOrgId);
        if (!Number.isFinite(numericRoot) || numericRoot <= 0) {
            return [];
        }
        const allOrgs = await this.orgManagementRepository.find({ select: ['organid', 'parentId'] });
        const childrenMap = new Map<number, number[]>();
        for (const org of allOrgs) {
            const pid = Number(org.parentId);
            if (Number.isFinite(pid) && pid > 0) {
                const list = childrenMap.get(pid) || [];
                list.push(org.organid);
                childrenMap.set(pid, list);
            }
        }
        const visited = new Set<number>([numericRoot]);
        const queue: number[] = [numericRoot];
        while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const childId of childrenMap.get(cur) || []) {
                if (!visited.has(childId)) {
                    visited.add(childId);
                    queue.push(childId);
                }
            }
        }
        return Array.from(visited);
    }

    async findAll() {
        const menus = await this.orgManagementRepository.find({ order: { organid: 'ASC' } });
        await this.attachLeaderUsers(menus);
        const result = [];
        menus.forEach(menu => {
            if (menu.parentId === null || menu.parentId === undefined) {
                result.push(menu);
            } else {
                // 如果有父组织，找到它并将当前组织添加到父组织的 children 数组中
                const parent = menus.find(m => m.organid === menu.parentId);
                if (parent) {
                    if (!parent.children) {
                        parent.children = [];
                    }
                    parent.children.push(menu);
                } else {
                    result.push(menu);
                }
            }
        });
        return result;
    }

    // 详情
    async findOneById(organid: number): Promise<OrgManagement> {
        // 查询组织信息并且同时加载员工列表
        const organization = await this.orgManagementRepository.findOne({
            where: { organid },
            relations: ['employees'], // 自动加载员工列表
        });

        if (!organization) {
            throw new HttpException('没有找到该组织', 404);
        }
        await this.attachLeaderUsers([organization]);
        // 返回组织信息及其员工列表
        return organization;
    }

    async findOne(id: number): Promise<OrgManagement> {
        return await this.orgManagementRepository.findOneBy({ organid: id });
    }

    async update(organid: number, updateOrgManagementDto: UpdateOrgManagementDto) {
        const obj = await this.findOne(organid);
        if (!obj) {
            throw new HttpException('不存在', 404);
        }
        if (
            updateOrgManagementDto.parentId !== undefined &&
            updateOrgManagementDto.parentId !== null &&
            Number(updateOrgManagementDto.parentId) === Number(organid)
        ) {
            throw new HttpException('上级组织不能选择当前组织自身', HttpStatus.BAD_REQUEST);
        }
        if (updateOrgManagementDto.orgcode) {
            await this.orgManagementRepository.findOne({
                where: {
                    orgcode: updateOrgManagementDto.orgcode,
                    organid: Not(organid),
                },
            });
        }
        // 删除updateOrgManagementDto 的 organid
        delete updateOrgManagementDto.organid;

        // if (existingOrg) {
        //     throw new HttpException('组织唯一编码重复', HttpStatus.BAD_REQUEST);
        // }
        // 合并有效字段到原有用户数据
        const updated = Object.assign(obj, updateOrgManagementDto);
        // 保存更新后的用户数据
        const result = await this.orgManagementRepository.save(updated);
        await this.dataScopeService?.invalidateAllCache();
        return result;
    }

    // 删除
    async remove(organid: number): Promise<void> {
        // return await this.orgManagementRepository.delete(organid);
        const result = await this.orgManagementRepository.delete(organid);
        if (result.affected === 0) {
            throw new HttpException('未找到组织', 404);
        }
        await this.dataScopeService?.invalidateAllCache();
    }

    /**
     * 根据组织 ID 向上递归追溯该组织归属的法人实体（公司节点）
     * 具备税号或 orgType === 'company' 优先，若无则追溯至最顶层根组织
     */
    async findCompanyByOrgId(organid: number): Promise<OrgManagement | null> {
        if (!organid) return null;
        let current = await this.orgManagementRepository.findOne({ where: { organid } });
        if (!current) return null;

        // 如果当前节点本身配置了税号或明确为公司主体，直接返回
        if (current.taxCode || current.orgType === 'company') {
            return current;
        }

        // 沿 parentId 链条递归向上追溯
        let visited = new Set<number>([organid]);
        while (current && current.parentId && !visited.has(current.parentId)) {
            visited.add(current.parentId);
            const parent = await this.orgManagementRepository.findOne({ where: { organid: current.parentId } });
            if (!parent) break;
            current = parent;
            if (current.taxCode || current.orgType === 'company') {
                return current;
            }
        }

        return current;
    }
}
