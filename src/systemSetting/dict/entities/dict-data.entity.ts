import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Index('idx_sys_dict_data_type_sort', ['dictType', 'sort', 'id'])
@Entity('sys_dict_data')
export class SysDictData {
    @PrimaryGeneratedColumn()
    id: number;

    @Column({ name: 'dict_type', length: 100 })
    dictType: string;

    @Column({ name: 'dict_label', length: 100 })
    dictLabel: string;

    @Column({ name: 'dict_value', length: 100 })
    dictValue: string;

    @Column({ name: 'tag_type', length: 20, nullable: true })
    tagType?: string;

    @Column({ type: 'int', default: 0 })
    sort: number;

    @Column({ length: 10, default: '1' })
    status: string;

    @Column({ name: 'is_default', length: 10, default: '0' })
    isDefault: string;

    @Column({ length: 500, nullable: true })
    remark?: string;

    @CreateDateColumn({ type: 'timestamp' })
    created_at: Date;

    @UpdateDateColumn({ type: 'timestamp' })
    updated_at: Date;
}
