import {
    CallHandler,
    ExecutionContext,
    Injectable,
    NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, throwError } from 'rxjs';
import { catchError, tap } from 'rxjs/operators';
import { AUDIT_LOG_METADATA_KEY, AuditBizLookup, AuditLogMetadata } from './audit-log.decorator';
import { AuditLogService, BizAuditHint } from './audit-log.service';
import {
    buildSanitizedAuditPayload,
    extractAuditErrorMessage,
    extractAuditTargetId,
    extractClientIp,
} from './audit-log.utils';

@Injectable()
export class AuditLogInterceptor implements NestInterceptor {
    constructor(
        private readonly reflector: Reflector,
        private readonly auditLogService: AuditLogService,
    ) {}

    intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
        if (context.getType() !== 'http') {
            return next.handle();
        }

        const metadata = this.reflector.getAllAndOverride<AuditLogMetadata>(
            AUDIT_LOG_METADATA_KEY,
            [context.getHandler(), context.getClass()],
        );
        if (!metadata) {
            return next.handle();
        }

        const req = context.switchToHttp().getRequest();
        const startAt = Date.now();
        const method = String(req?.method || 'POST').toUpperCase();
        const path = String(req?.originalUrl || req?.url || '').split('?')[0].slice(0, 255);
        const ip = extractClientIp(req);
        const requestPayload = buildSanitizedAuditPayload(req);
        const initialTargetId = extractAuditTargetId(req, metadata.targetIdKey);
        const bizLookup = metadata.bizLookup;
        const isDeleteRoute = /\/(delete|remove|deletePage|deletemenu)(\/|$)/i.test(path);
        const preLookupPromise =
            bizLookup && isDeleteRoute
                ? this.resolvePreLabel(bizLookup, this.buildBizHint(bizLookup, req, null, path))
                : null;

        return next.handle().pipe(
            tap(res => {
                const payload =
                    res && typeof res === 'object' && 'code' in res && 'data' in res ? res.data : res;
                const operator = this.resolveOperator(req, payload);
                const resolvedTargetId =
                    initialTargetId ||
                    this.extractResponseTargetId(payload) ||
                    (operator.operatorId ? String(operator.operatorId) : null);

                void this.emitAuditLog(
                    {
                        operatorId: operator.operatorId,
                        operatorName: operator.operatorName,
                        module: metadata.module,
                        action: metadata.action,
                        method,
                        path,
                        targetId: resolvedTargetId,
                        requestPayload,
                        status: 'SUCCESS',
                        errorMessage: null,
                        ip,
                        durationMs: Date.now() - startAt,
                        bizHint: bizLookup ? this.buildBizHint(bizLookup, req, payload, path) : null,
                    },
                    preLookupPromise,
                );
            }),
            catchError(err => {
                const operator = this.resolveOperator(req, null);
                void this.emitAuditLog(
                    {
                        operatorId: operator.operatorId,
                        operatorName: operator.operatorName,
                        module: metadata.module,
                        action: metadata.action,
                        method,
                        path,
                        targetId: initialTargetId,
                        requestPayload,
                        status: 'FAIL',
                        errorMessage: extractAuditErrorMessage(err),
                        ip,
                        durationMs: Date.now() - startAt,
                        bizHint: bizLookup ? this.buildBizHint(bizLookup, req, null, path) : null,
                    },
                    preLookupPromise,
                );
                return throwError(() => err);
            }),
        );
    }

    private resolvePreLabel(type: AuditBizLookup, hint: BizAuditHint): Promise<string | null> | null {
        if (typeof this.auditLogService.resolveBizLabel === 'function') {
            return this.auditLogService.resolveBizLabel(hint);
        }
        if (type === 'crudPage' && typeof this.auditLogService.resolveCrudPageLabel === 'function') {
            return this.auditLogService.resolveCrudPageLabel(hint);
        }
        return null;
    }

    private async emitAuditLog(
        entry: Parameters<AuditLogService['record']>[0],
        preLookupPromise: Promise<string | null> | null,
    ): Promise<void> {
        if (preLookupPromise && entry.bizHint && !entry.bizHint.label) {
            try {
                const preLabel = await preLookupPromise;
                if (preLabel) {
                    entry.bizHint = { ...entry.bizHint, label: preLabel };
                }
            } catch {
                // 静默回退到异步 record 中的常规解析
            }
        }
        await this.auditLogService.record(entry);
    }

    private extractResponseTargetId(payload: any): string | null {
        if (!payload || typeof payload !== 'object') return null;
        for (const candidate of [payload.id, payload.organid, payload.instanceId, payload.page?.id]) {
            if (candidate !== undefined && candidate !== null && candidate !== '') {
                return String(candidate);
            }
        }
        return null;
    }

    private buildBizHint(type: AuditBizLookup, req: any, payload: any, path: string): BizAuditHint {
        const body = req?.body && typeof req.body === 'object' ? req.body : {};
        const data = payload && typeof payload === 'object' ? payload : {};

        if (type === 'crudPage') {
            const isPageEntity = /\/(savePage|deletePage|convertFromFormDesign)(\/|$)/.test(path);
            return {
                type,
                label: data?.page?.name || data?.name || body?.name || null,
                id:
                    body?.pageId ??
                    data?.page?.id ??
                    data?.pageId ??
                    (isPageEntity ? (body?.id ?? data?.id ?? null) : null),
                code:
                    body?.pageCode ??
                    data?.page?.code ??
                    data?.pageCode ??
                    (isPageEntity ? (body?.code ?? data?.code ?? null) : body?.code ?? data?.code ?? null),
            };
        }

        const label =
            data?.title ||
            data?.name ||
            data?.organame ||
            data?.dictName ||
            data?.dictLabel ||
            data?.username ||
            body?.title ||
            body?.name ||
            body?.organame ||
            body?.dictName ||
            body?.dictLabel ||
            body?.username ||
            null;

        const id =
            body?.instanceId ??
            data?.instanceId ??
            body?.organid ??
            data?.organid ??
            body?.id ??
            data?.id ??
            null;

        const code = body?.code ?? body?.dictType ?? data?.code ?? data?.dictType ?? null;

        return {
            type,
            label: typeof label === 'string' && label.trim() ? label.trim() : null,
            id: Number.isFinite(Number(id)) && Number(id) > 0 ? Number(id) : null,
            code: typeof code === 'string' && code.trim() ? code.trim() : null,
        };
    }

    private resolveOperator(
        req: any,
        payload: any,
    ): { operatorId: number | null; operatorName: string | null } {
        const userFromReq = req?.user;
        const userFromLogin =
            payload && typeof payload === 'object' ? payload.informationObject : null;
        const rawUserId = userFromReq?.userId ?? userFromReq?.id ?? userFromLogin?.id;
        const operatorId = Number.isFinite(Number(rawUserId)) && Number(rawUserId) > 0
            ? Number(rawUserId)
            : null;

        const rawName =
            userFromReq?.username ||
            userFromLogin?.username ||
            userFromLogin?.name ||
            (typeof req?.body?.username === 'string' ? req.body.username.trim() : '');

        return {
            operatorId,
            operatorName: rawName ? String(rawName).slice(0, 128) : null,
        };
    }
}
