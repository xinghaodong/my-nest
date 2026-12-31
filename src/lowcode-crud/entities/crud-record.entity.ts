import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Index('idx_crud_record_page_id_id', ['pageId', 'id'])
@Index('idx_crud_record_page_created', ['pageId', 'created_at'])
@Index('idx_crud_record_page_owner', ['pageId', 'createdById'])
@Index('idx_crud_record_page_dept', ['pageId', 'deptId'])
@Entity('crud_record')
export class CrudRecord {
    @PrimaryGeneratedColumn()
    id: number;

    @Column({ name: 'page_id' })
    pageId: number;

    @Index()
    @Column({ name: 'page_code', length: 100 })
    pageCode: string;

    @Column({ type: 'jsonb' })
    data: Record<string, any>;

    @Column({ name: 'created_by', length: 100, nullable: true })
    createdBy?: string;

    @Index()
    @Column({ name: 'created_by_id', type: 'bigint', nullable: true })
    createdById?: number | null;

    @Index()
    @Column({ name: 'dept_id', type: 'bigint', nullable: true })
    deptId?: number | null;

    @Column({ name: 'approval_instance_id', type: 'bigint', nullable: true })
    approvalInstanceId?: number | null;

    @CreateDateColumn({ type: 'timestamp' })
    created_at: Date;

    @UpdateDateColumn({ type: 'timestamp' })
    updated_at: Date;
}
