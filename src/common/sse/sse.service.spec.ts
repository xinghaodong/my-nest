import { MessageEvent } from '@nestjs/common';
import { SseService } from './sse.service';

describe('SseService', () => {
    let service: SseService;

    beforeEach(() => {
        jest.useFakeTimers();
        service = new SseService();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('should push targeted events to user and clean up on unsubscribe', () => {
        const receivedA: MessageEvent[] = [];
        const receivedB: MessageEvent[] = [];

        const subA = service.subscribe(101).subscribe(ev => receivedA.push(ev));
        const subB = service.subscribe(202).subscribe(ev => receivedB.push(ev));

        expect(service.getOnlineUserCount()).toBe(2);
        expect(service.getConnectionCount()).toBe(2);

        jest.advanceTimersByTime(60);
        expect(receivedA[0]?.type).toBe('connected');
        expect(receivedB[0]?.type).toBe('connected');

        service.pushToUser(101, 'notification', { id: 1, title: '待办提醒' });
        expect(receivedA.some(ev => ev.type === 'notification')).toBe(true);
        expect(receivedB.some(ev => ev.type === 'notification')).toBe(false);

        service.broadcast('reconstruction', { type: 'task_completed', data: { id: 't-1' } });
        expect(receivedA.some(ev => ev.type === 'reconstruction')).toBe(true);
        expect(receivedB.some(ev => ev.type === 'reconstruction')).toBe(true);

        subA.unsubscribe();
        expect(service.getOnlineUserCount()).toBe(1);
        expect(service.getConnectionCount()).toBe(1);

        subB.unsubscribe();
        expect(service.getOnlineUserCount()).toBe(0);
        expect(service.getConnectionCount()).toBe(0);
    });
});
