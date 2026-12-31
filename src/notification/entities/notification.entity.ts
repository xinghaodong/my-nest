import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type NotificationType = 'todo' | 'approved' | 'rejected' | 'info';

@Index('idx_sys_notification_user_read', ['userId', 'isRead', 'id'])
@Entity('sys_notification')
export class SysNotification {
    @PrimaryGeneratedColumn()
    id: number;

    @Column({ name: 'user_id' })
    userId: number;

    @Column({ length: 32, default: 'info' })
    type: NotificationType | string;

    @Column({ length: 160 })
    title: string;

    @Column({ type: 'text', nullable: true })
    content?: string;

    @Column({ name: 'biz_type', length: 48, default: 'workflow' })
    bizType: string;

    @Column({ name: 'biz_id', nullable: true })
    bizId?: number | null;

    @Column({ name: 'target_component', length: 120, nullable: true })
    targetComponent?: string | null;

    @Column({ name: 'is_read', default: false })
    isRead: boolean;

    @Column({ name: 'read_at', type: 'timestamp', nullable: true })
    readAt?: Date | null;

    @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
    created_at: Date;
}
