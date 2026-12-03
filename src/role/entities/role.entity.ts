import { InternalUser } from 'src/internalusers/entities/internaluser.entity';
import { Menu } from 'src/menus/entities/menu.entity';
import { Column, CreateDateColumn, Entity, JoinTable, ManyToMany, OneToMany, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity()
export class Role {
    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    name: string;

    // 是否有效
    @Column()
    states: number;

    /**
     * 数据权限范围:
     * '1' 全部数据权限
     * '2' 本部门及以下数据权限
     * '3' 仅本部门数据权限
     * '4' 仅本人数据权限 (安全默认)
     * '5' 自定义部门数据权限 (预留)
     */
    @Column({ name: 'data_scope', length: 16, default: '4' })
    dataScope: string;

    @CreateDateColumn({ type: 'timestamp' })
    created_at: Date;

    @UpdateDateColumn({ type: 'timestamp' })
    updated_at: Date;

    @ManyToMany(() => Menu, menu => menu.roles, { cascade: ['insert', 'update', 'remove'] }) // 仅设置插入和更新级联
    @JoinTable() // 这个装饰器会告诉 TypeORM 需要创建中间表
    menus: Menu[];

    @ManyToMany(() => InternalUser)
    @JoinTable()
    users: InternalUser[];
}
