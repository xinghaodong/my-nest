import { HttpException } from '@nestjs/common';

const SENSITIVE_KEYS = new Set([
    'password',
    'oldpassword',
    'newpassword',
    'confirmpassword',
    'pwd',
    'token',
    'refreshtoken',
    'accesstoken',
    'secret',
    'apikey',
    'authorization',
]);

const MAX_PAYLOAD_LENGTH = 4000;
const MAX_ERROR_LENGTH = 500;
const MAX_DEPTH = 6;

/**
 * 递归脱敏请求参数对象，避免密码、Token 等机密信息落入审计日志
 */
export function sanitizeAuditValue(value: any, depth = 0, seen = new WeakSet<object>()): any {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (depth >= MAX_DEPTH) {
        return '[MaxDepth]';
    }
    if (typeof value !== 'object') {
        return String(value);
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);

    if (Array.isArray(value)) {
        return value.slice(0, 50).map(item => sanitizeAuditValue(item, depth + 1, seen));
    }

    const sanitized: Record<string, any> = {};
    for (const [key, val] of Object.entries(value)) {
        if (SENSITIVE_KEYS.has(key.toLowerCase())) {
            sanitized[key] = '***';
        } else {
            sanitized[key] = sanitizeAuditValue(val, depth + 1, seen);
        }
    }
    return sanitized;
}

/**
 * 组装脱敏且限长的请求参数 JSON 字符串
 */
export function buildSanitizedAuditPayload(req: {
    body?: any;
    query?: any;
    params?: any;
}): string | null {
    const snapshot: Record<string, any> = {};

    if (req?.params && typeof req.params === 'object' && Object.keys(req.params).length > 0) {
        snapshot.params = sanitizeAuditValue(req.params);
    }
    if (req?.query && typeof req.query === 'object' && Object.keys(req.query).length > 0) {
        snapshot.query = sanitizeAuditValue(req.query);
    }
    if (req?.body !== undefined && req.body !== null) {
        if (Array.isArray(req.body)) {
            if (req.body.length > 0) snapshot.body = sanitizeAuditValue(req.body);
        } else if (typeof req.body === 'object') {
            if (Object.keys(req.body).length > 0) snapshot.body = sanitizeAuditValue(req.body);
        } else if (String(req.body).length > 0) {
            snapshot.body = sanitizeAuditValue(req.body);
        }
    }

    if (Object.keys(snapshot).length === 0) {
        return null;
    }

    const rawJson = JSON.stringify(snapshot);
    if (rawJson.length <= MAX_PAYLOAD_LENGTH) {
        return rawJson;
    }
    return `${rawJson.slice(0, MAX_PAYLOAD_LENGTH)}...(truncated)`;
}

/**
 * 从请求入参或响应体中提取目标资源标识
 */
export function extractAuditTargetId(
    req: { body?: any; params?: any; query?: any },
    preferredKey?: string,
): string | null {
    const candidates = [
        preferredKey,
        'id',
        'organid',
        'instanceId',
        'ids',
        'pageId',
        'pageCode',
        'userId',
        'roleId',
        'menuId',
    ].filter((k): k is string => Boolean(k));

    for (const source of [req?.body, req?.params, req?.query]) {
        if (!source) continue;
        if (Array.isArray(source) && source.length > 0) {
            return formatTargetValue(source);
        }
        if (typeof source !== 'object') continue;
        for (const key of candidates) {
            const val = source[key];
            if (val !== undefined && val !== null && val !== '') {
                return formatTargetValue(val);
            }
        }
    }
    return null;
}

function formatTargetValue(val: any): string {
    const str = Array.isArray(val) ? val.join(',') : String(val);
    return str.length > 120 ? `${str.slice(0, 117)}...` : str;
}

/**
 * 提取请求客户端 IP 地址
 */
export function extractClientIp(req: any): string | null {
    const forwarded = req?.headers?.['x-forwarded-for'];
    let raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof raw === 'string' && raw.includes(',')) {
        raw = raw.split(',')[0].trim();
    }
    const ip = raw || req?.ip || req?.socket?.remoteAddress || null;
    if (!ip) return null;
    const normalized = String(ip).replace(/^::ffff:/, '').trim();
    return normalized.slice(0, 64) || null;
}

/**
 * 从异常对象中安全提取简洁可读的失败原因
 */
export function extractAuditErrorMessage(err: any): string {
    if (!err) return '未知异常';
    let message: any = err.message || '请求执行失败';

    if (err instanceof HttpException || typeof err.getResponse === 'function') {
        const res = err.getResponse();
        if (typeof res === 'string') {
            message = res;
        } else if (res && typeof res === 'object') {
            if (Array.isArray(res.message) && res.message.length > 0) {
                message = res.message[0];
            } else if (typeof res.message === 'string') {
                message = res.message;
            } else if (typeof res.error === 'string') {
                message = res.error;
            }
        }
    }

    const text = typeof message === 'string' ? message : JSON.stringify(message);
    return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 3)}...` : text;
}
