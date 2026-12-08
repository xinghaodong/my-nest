import { Injectable, Logger, MessageEvent } from '@nestjs/common';
import { interval, merge, Observable, Subject } from 'rxjs';
import { finalize, map } from 'rxjs/operators';

@Injectable()
export class SseService {
    private readonly logger = new Logger(SseService.name);
    private readonly userStreams = new Map<number, Set<Subject<MessageEvent>>>();

    /**
     * 为指定已登录用户建立统一 SSE 订阅流（支持同账号多标签页并发，内置 25s 心跳）
     */
    subscribe(userId: number): Observable<MessageEvent> {
        const cleanUserId = Number(userId);
        const subject = new Subject<MessageEvent>();
        let streamSet = this.userStreams.get(cleanUserId);
        if (!streamSet) {
            streamSet = new Set();
            this.userStreams.set(cleanUserId, streamSet);
        }
        streamSet.add(subject);

        // 建连后推送握手事件，通知前端更新在线状态
        setTimeout(() => {
            if (!subject.closed) {
                subject.next({
                    type: 'connected',
                    data: { userId: cleanUserId, ts: Date.now() },
                });
            }
        }, 50);

        const heartbeat$ = interval(25000).pipe(
            map(
                (): MessageEvent => ({
                    type: 'ping',
                    data: { ts: Date.now() },
                }),
            ),
        );

        return merge(subject.asObservable(), heartbeat$).pipe(
            finalize(() => {
                const set = this.userStreams.get(cleanUserId);
                if (set) {
                    set.delete(subject);
                    if (set.size === 0) {
                        this.userStreams.delete(cleanUserId);
                    }
                }
                if (!subject.closed) {
                    subject.complete();
                }
            }),
        );
    }

    /**
     * 定向推送事件给指定用户的所有在线客户端标签页
     */
    pushToUser(userId: number, eventName: string, payload: unknown): void {
        const cleanUserId = Number(userId);
        const streams = this.userStreams.get(cleanUserId);
        if (!streams || streams.size === 0) return;

        for (const subject of streams) {
            this.safeEmit(subject, eventName, payload, `用户 #${cleanUserId}`);
        }
    }

    /**
     * 向全站所有已登录在线连接广播业务事件（如实景三维重建任务实时进度）
     */
    broadcast(eventName: string, payload: unknown): void {
        for (const [uid, streams] of this.userStreams.entries()) {
            for (const subject of streams) {
                this.safeEmit(subject, eventName, payload, `广播->用户 #${uid}`);
            }
        }
    }

    getOnlineUserCount(): number {
        return this.userStreams.size;
    }

    getConnectionCount(): number {
        let count = 0;
        for (const streams of this.userStreams.values()) {
            count += streams.size;
        }
        return count;
    }

    private safeEmit(subject: Subject<MessageEvent>, eventName: string, payload: unknown, targetLabel: string): void {
        if (subject.closed) return;
        try {
            subject.next({
                type: eventName,
                data: payload as any,
            });
        } catch (err: any) {
            this.logger.warn(`SSE 推送 (${eventName} -> ${targetLabel}) 失败: ${err?.message || err}`);
        }
    }
}
