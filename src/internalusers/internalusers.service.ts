import { Injectable, HttpException, HttpStatus, Logger, Optional } from '@nestjs/common';
import { CreateInternaluserDto } from './dto/create-internaluser.dto';
import { UpdateInternaluserDto } from './dto/update-internaluser.dto';
import { InternalUser } from './entities/internaluser.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Not } from 'typeorm';
import { FileList } from '../filelist/entities/filelist.entity';
import { Role } from 'src/role/entities/role.entity';
import * as bcrypt from 'bcryptjs';
import { ConfigService } from '@nestjs/config';
import { OrgManagementService } from '../systemSetting/org-management/org-management.service';
import { plainToInstance } from 'class-transformer';
import { BaseService } from '../common/services/base.service';
import { PageResult } from '../common/dto/pagination-query.dto';
import { QueryInternaluserDto } from './dto/query-internaluser.dto';
import { DataScopeService } from '../common/data-scope/data-scope.service';

@Injectable()
export class InternalusersService extends BaseService<InternalUser> {
    constructor(
        @InjectRepository(InternalUser)
        private usersRepository: Repository<InternalUser>,
        // 注入附件表
        @InjectRepository(FileList)
        private fileRepository: Repository<FileList>,
        // 角色表
        @InjectRepository(Role)
        private roleRepository: Repository<Role>,
        // 配置服务
        private readonly configService: ConfigService,
        // 注入组织服务
        private readonly orgManagementService: OrgManagementService, // 注入 OrgManagementService
        @Optional()
        private readonly dataScopeService?: DataScopeService,
    ) {
        super(usersRepository);
    }
    // 检测邮箱，账号是否存在 (支持新增与更新时的严格排他唯一性校验)
    async checkEmail(user: { email?: string; username?: string }, updateId: number = 0): Promise<void> {
        const { email, username } = user;
        const targetId = updateId ? Number(updateId) : 0;

        // 1. 检查邮箱唯一性 (排除当前更新的用户自身)
        if (email && typeof email === 'string' && email.trim()) {
            const cleanEmail = email.trim();
            const existingEmailUser = await this.usersRepository.findOne({
                where: targetId > 0
                    ? { email: cleanEmail, id: Not(targetId) }
                    : { email: cleanEmail },
            });

            if (existingEmailUser) {
                throw new HttpException('该邮箱已被其他用户使用', HttpStatus.BAD_REQUEST);
            }
        }

        // 2. 检查用户名唯一性 (排除当前更新的用户自身)
        if (username && typeof username === 'string' && username.trim()) {
            const cleanUsername = username.trim();
            const existingUsernameUser = await this.usersRepository.findOne({
                where: targetId > 0
                    ? { username: cleanUsername, id: Not(targetId) }
                    : { username: cleanUsername },
            });

            if (existingUsernameUser) {
                throw new HttpException('该账号已被其他用户使用', HttpStatus.BAD_REQUEST);
            }
        }
    }

    async findByUsername(username: string): Promise<InternalUser | undefined> {
        return this.usersRepository.findOne({ where: { username } });
    }
    // 验证用户
    async validateUser(username: string, password: string): Promise<InternalUser | null> {
        const user = await this.findByUsername(username);
        // 如果没有找到用户或用户没有密码，则直接返回 null
        if (!user || !user.password) {
            throw new HttpException('用户或密码不正确', HttpStatus.INTERNAL_SERVER_ERROR);
        }
        // 确保传入的密码是明文字符串，而用户的密码是哈希密码
        const isPasswordValid = await bcrypt.compare(password, user.password);
        console.log('password match result:', isPasswordValid);
        if (isPasswordValid) {
            return user; // 验证成功返回用户对象
        }
        return null; // 验证失败返回 null
    }

    /**
     * 分页多条件高级查询内部用户列表
     * 基于 BaseService 通用引擎，支持账号/姓名/邮箱模糊检索、组织机构过滤（含可选下级子组织展开）、角色多选及时间区间筛选
     */
    async findAll(query: QueryInternaluserDto = new QueryInternaluserDto()): Promise<PageResult<InternalUser>> {
        const { organid, includeChildren, ...restQuery } = query || ({} as QueryInternaluserDto);
        let targetOrgIds: number[] | null = null;
        if (organid !== undefined && organid !== null && `${organid}` !== '') {
            const numericOrgId = Number(organid);
            if (Number.isFinite(numericOrgId) && numericOrgId > 0) {
                targetOrgIds = includeChildren
                    ? await this.orgManagementService.collectDescendantOrgIds(numericOrgId)
                    : [numericOrgId];
            }
        }

        return this.findPage(
            restQuery as QueryInternaluserDto,
            {
                alias: 'user',
                likeFields: ['username', 'name', 'email'],
                inFields: {
                    'roles.id': 'roles',
                },
                dateFields: ['created_at', 'updated_at'],
            },
            qb => {
                qb.leftJoin('user.avatar', 'avatar')
                    .addSelect(['avatar.id', 'avatar.filePath'])
                    .leftJoin('user.roles', 'roles')
                    .addSelect(['roles.id', 'roles.name'])
                    .leftJoin('user.organization', 'organization')
                    .addSelect(['organization.organid', 'organization.organame', 'organization.orgType']);

                if (targetOrgIds?.length) {
                    qb.andWhere('user.organid IN (:...targetOrgIds)', { targetOrgIds });
                }
            },
        );
    }

    async findAllNoPage(): Promise<InternalUser[]> {
        const users = await this.usersRepository.find({
            relations: ['roles', 'avatar'],
            select: {
                roles: { id: true, name: true },
                avatar: { id: true, filePath: true },
            },
            order: { id: 'DESC' },
        });
        return plainToInstance(InternalUser, users);
    }

    /**
     * 创建内部用户
     * 此函数负责处理内部用户的创建逻辑，包括验证邮箱、关联文件和角色、密码加密等步骤
     * @param user CreateInternaluserDto 类型的对象，包含创建用户所需的信息
     * @returns 返回 Promise<InternalUser> 类型的 Promise 对象
     */
    async create(user: CreateInternaluserDto): Promise<InternalUser> {
        try {
            // 检查邮箱是否可用
            await this.checkEmail(user, 0);
            // 如果传了 avatars，则找到对应的 FileList 实体
            if (user.avatars) {
                const fileList = await this.fileRepository.findOne({ where: { id: user.avatars } });
                if (!fileList) {
                    throw new Error('未能找到对应的附件');
                }
                user.avatar = fileList; // 将 FileList 实体赋值给 avatar
            }
            // 关联组织
            const organization = await this.orgManagementService.findOne(user.organid);
            const { roleIds } = user;
            // 根据角色 ID 数组查找角色实体
            const roles = await this.roleRepository.find({ where: { id: In(roleIds) } });
            // 对密码进行加密
            user.password = this.configService.get<string>('DEFAULT_PASSWORD'); // 设置默认密码
            const hashedPassword = await bcrypt.hash(user.password, 10);
            user.password = hashedPassword;
            // 创建一个新的用户实体，并关联角色和组织
            const newUser = this.usersRepository.create({ ...user, roles, organization });
            const result = await this.usersRepository.save(newUser); // 调用 save 方法
            return result;
        } catch (error) {
            throw new HttpException(`${error.message}`, HttpStatus.INTERNAL_SERVER_ERROR); // 重新抛出错误，以便调用者知道失败原因
        }
    }
    // 更新用户
    async update(id: number, updateUserDto: UpdateInternaluserDto): Promise<InternalUser> {
        try {
            const logger = new Logger('InternalusersService');
            // 首先检查用户是否存在
            const existingUser = await this.findOne(id);
            if (!existingUser) {
                throw new HttpException('用户不存在', 404);
            }
            const { roleIds } = updateUserDto;
            if (roleIds) {
                const roles = await this.roleRepository.find({ where: { id: In(roleIds) } });
                existingUser.roles = roles;
                // updateUserDto.roleIds = roles.map(role => role.id) || [];
            }
            await this.checkEmail(updateUserDto, id);
            // 删除 `id` 字段，确保不会覆盖主键
            delete updateUserDto.id;
            delete updateUserDto.theme;
            if (!updateUserDto.avatars) {
                // 如果未传递 `avatars`，保留原有值
                delete updateUserDto.avatars;
            }
            // 查找角色
            // 合并有效字段到原有用户数据
            Object.assign(existingUser, updateUserDto);
            // logger.debug('updateUserDto', JSON.stringify(existingUser));
            // 保存更新后的用户数据
            // logger.warn('updateUserDto', JSON.stringify(existingUser));
            const result = await this.usersRepository.save(existingUser);
            await this.dataScopeService?.invalidateUserCache(id);
            logger.warn('updateUserDto', result);
            return result;
        } catch (error) {
            throw new HttpException(`${error.message}`, 500);
        }
    }
    // 根据id查找人员实现controller里的findOne方法
    async findOne(id: number): Promise<InternalUser> {
        return await this.usersRepository.findOneBy({
            id: id,
        });
    }
    // post 删除方法
    async remove(id: number): Promise<void> {
        const result = await this.usersRepository.delete(id);
        if (result.affected === 0) {
            throw new HttpException('没找到用户', 404);
        }
        await this.dataScopeService?.invalidateUserCache(id);
    }
    // 用户详情数据
    async findOneAll(id: number): Promise<InternalUser> {
        // 这里有两种方式加载关联的表数据
        // 1.使用 @Column 字段来存储外键 (organid)
        // 2.使用 @ManyToOne 来建立外键关系
        // 当前使用的是第1种
        const user = await this.usersRepository.findOne({
            where: { id },
            relations: ['roles', 'avatar'],
        });
        if (!user) {
            throw new HttpException('没找到用户', 404);
        }
        const roleIds = user.roles.map(item => item.id);
        delete user.roles;
        // 转换实体为 DTO，自动排除 password 字段
        const userDto = plainToInstance(InternalUser, user);
        // 手动查询组织信息（懒加载）
        // const organization = user.organid ? await this.orgManagementService.findOne(user.organid) : null;
        return {
            ...userDto,
            roleIds,
            organid: user.organid,
        };
    }

    /**
     * 根据用户id获取所属的
     * @param userId 用户 ID 查询属于的角色
     */
    async getRoleMenusByUserId(userId: number): Promise<Role[]> {
        const user = await this.usersRepository.findOne({
            where: { id: userId },
            relations: ['roles'], // 加载当前用户的角色
        });
        return user.roles;
    }
    /**
     *
     */
    async updateTheme(userId: number, theme: string): Promise<string> {
        // 根据传来的userId 找到数据库的用户
        const user = await this.usersRepository.findOne({
            where: { id: userId },
        });
        // 修改数据库的 user.theme 信息
        user.theme = theme;
        console.log('user', user);
        const ret = await this.usersRepository.save({
            ...user,
            theme,
        });
        return ret.theme;
    }

    async findOneAllToken(id: number): Promise<InternalUser> {
        console.log('id', id);
        const user = await this.usersRepository.findOne({ where: { id } });
        const data = plainToInstance(InternalUser, user);
        if (!data) throw new HttpException('未找到', 404);
        return data;
    }

    /**
     * 轻量查询用户基础信息 (用于审批流显示审批人/特批人姓名)
     */
    async findUserSimple(id: number): Promise<{ id: number; name: string; username: string } | null> {
        if (!id) return null;
        try {
            const user = await this.usersRepository.findOne({
                where: { id },
                select: ['id', 'name', 'username'],
            });
            return user || null;
        } catch {
            return null;
        }
    }
}
