import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { NotificationType, SysNotification } from './entities/notification.entity';
import { QueryNotificationDto } from './dto/query-notification.dto';
import { SseService } from '../common/sse/sse.service';

export interface NotifyUsersPayload {
    userIds: number[];
    type: NotificationType;
    title: string;
    content?: string;
    bizType?: string;
    bizId?: number | null;
    targetComponent?: string | null;
}

@Injectable()
export class NotificationService {
    private readonly logger = new Logger(NotificationService.name);

    constructor(
        @InjectRepository(SysNotification)
        private readonly notificationRepo: Repository<SysNotification>,
        @Optional()
        private readonly sseService?: SseService,
    ) {}

    /**
     * 落库站内信并向所有在线目标用户实时推送 SSE 提醒（容错不阻断主流程）
     */
    async notifyUsers(payload: NotifyUsersPayload): Promise<SysNotification[]> {
        const uniqueIds = Array.from(
            new Set((payload.userIds || []).map(id => Number(id)).filter(id => Number.isFinite(id) && id > 0)),
        );
        if (uniqueIds.length === 0) return [];

        try {
            const entities = uniqueIds.map(uid =>
                this.notificationRepo.create({
                    userId: uid,
                    type: payload.type || 'info',
                    title: String(payload.title || '系统通知').slice(0, 160),
                    content: payload.content || '',
                    bizType: payload.bizType || 'workflow',
                    bizId: payload.bizId ?? null,
                    targetComponent: payload.targetComponent ?? null,
                    isRead: false,
                    readAt: null,
                }),
            );
            const saved = await this.notificationRepo.save(entities);
            for (const item of saved) {
                this.sseService?.pushToUser(item.userId, 'notification', item);
            }
            return saved;
        } catch (err: any) {
            this.logger.warn(`发送站内信失败: ${err?.message || err}`);
            return [];
        }
    }

    async getUnreadCount(userId: number): Promise<number> {
        return await this.notificationRepo.count({
            where: { userId: Number(userId), isRead: false },
        });
    }

    async listMyNotifications(userId: number, query: QueryNotificationDto = new QueryNotificationDto()) {
        const page = Math.max(1, Number(query.page) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 15));

        const qb = this.notificationRepo
            .createQueryBuilder('n')
            .where('n.userId = :userId', { userId: Number(userId) });

        if (query.readFilter === 'unread') {
            qb.andWhere('n.isRead = :isRead', { isRead: false });
        } else if (query.readFilter === 'read') {
            qb.andWhere('n.isRead = :isRead', { isRead: true });
        }

        if (query.type && query.type.trim()) {
            qb.andWhere('n.type = :type', { type: query.type.trim() });
        }

        qb.orderBy('n.isRead', 'ASC')
            .addOrderBy('n.id', 'DESC')
            .skip((page - 1) * pageSize)
            .take(pageSize);

        const [data, total] = await qb.getManyAndCount();
        const unreadCount = await this.getUnreadCount(userId);

        return {
            data,
            total,
            page,
            pageSize,
            totalPages: Math.ceil(total / pageSize),
            unreadCount,
        };
    }

    async markAsRead(userId: number, id: number): Promise<{ id: number; unreadCount: number }> {
        const target = await this.notificationRepo.findOne({
            where: { id: Number(id), userId: Number(userId) },
        });
        if (!target) {
            throw new NotFoundException('通知消息不存在或无权操作');
        }
        if (!target.isRead) {
            target.isRead = true;
            target.readAt = new Date();
            await this.notificationRepo.save(target);
        }
        const unreadCount = await this.getUnreadCount(userId);
        return { id: target.id, unreadCount };
    }

    async markAllAsRead(userId: number): Promise<{ affected: number; unreadCount: number }> {
        const res = await this.notificationRepo
            .createQueryBuilder()
            .update(SysNotification)
            .set({ isRead: true, readAt: new Date() })
            .where('user_id = :userId AND is_read = :isRead', { userId: Number(userId), isRead: false })
            .execute();

        return {
            affected: res.affected || 0,
            unreadCount: 0,
        };
    }

    async removeNotification(userId: number, id: number): Promise<{ unreadCount: number }> {
        const res = await this.notificationRepo.delete({
            id: Number(id),
            userId: Number(userId),
        });
        if (!res.affected) {
            throw new NotFoundException('通知消息不存在或无权删除');
        }
        const unreadCount = await this.getUnreadCount(userId);
        return { unreadCount };
    }
}
