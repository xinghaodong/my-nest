import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('sys_dict_type')
export class SysDictType {
    @PrimaryGeneratedColumn()
    id: number;

    @Column({ name: 'dict_name', length: 100 })
    dictName: string;

    @Column({ name: 'dict_type', length: 100, unique: true })
    dictType: string;

    @Column({ length: 10, default: '1' })
    status: string;

    @Column({ length: 500, nullable: true })
    remark?: string;

    @CreateDateColumn({ type: 'timestamp' })
    created_at: Date;

    @UpdateDateColumn({ type: 'timestamp' })
    updated_at: Date;
}
