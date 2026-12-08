import {
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryGeneratedColumn,
} from 'typeorm';

export type AuditLogStatus = 'SUCCESS' | 'FAIL';

@Entity('sys_audit_log')
export class SysAuditLog {
    @PrimaryGeneratedColumn()
    id: number;

    @Index()
    @Column({ type: 'int', nullable: true })
    operatorId: number | null;

    @Column({ type: 'varchar', length: 128, nullable: true })
    operatorName: string | null;

    @Index()
    @Column({ type: 'varchar', length: 64 })
    module: string;

    @Column({ type: 'varchar', length: 128 })
    action: string;

    @Column({ type: 'varchar', length: 16 })
    method: string;

    @Column({ type: 'varchar', length: 255 })
    path: string;

    @Column({ type: 'varchar', length: 128, nullable: true })
    targetId: string | null;

    @Column({ type: 'text', nullable: true })
    requestPayload: string | null;

    @Index()
    @Column({ type: 'varchar', length: 16, default: 'SUCCESS' })
    status: AuditLogStatus;

    @Column({ type: 'varchar', length: 500, nullable: true })
    errorMessage: string | null;

    @Column({ type: 'varchar', length: 64, nullable: true })
    ip: string | null;

    @Column({ type: 'int', default: 0 })
    durationMs: number;

    @Index()
    @CreateDateColumn({ type: 'timestamp' })
    created_at: Date;
}
