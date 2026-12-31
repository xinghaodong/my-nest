import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export type SttProviderName = 'siliconflow' | 'zhipu' | 'local';

export interface SttTranscribeInput {
    buffer: Buffer;
    originalname?: string;
    mimetype?: string;
    provider?: string;
}

export interface SttTranscribeResult {
    text: string;
    provider: SttProviderName;
    model: string;
    elapsedMs: number;
    fallbackUsed: boolean;
}

interface ProviderConfig {
    name: SttProviderName;
    endpoint: string;
    apiKey: string;
    model: string;
}

const DEFAULT_TIMEOUT_MS = 35000;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const ALLOWED_PROVIDERS = new Set<SttProviderName>(['siliconflow', 'zhipu', 'local']);

@Injectable()
export class RouteSttService {
    private readonly logger = new Logger(RouteSttService.name);

    private normalizeProvider(raw?: string): SttProviderName | undefined {
        const val = String(raw || '')
            .trim()
            .toLowerCase();
        if (val === 'siliconflow' || val === 'sf') return 'siliconflow';
        if (val === 'zhipu' || val === 'zp' || val === 'glm') return 'zhipu';
        if (val === 'local' || val === 'funasr') return 'local';
        return undefined;
    }

    private resolveConfig(provider: SttProviderName): ProviderConfig | null {
        if (provider === 'siliconflow') {
            const apiKey = (process.env.SILICONFLOW_API_KEY || '').trim();
            if (!apiKey) return null;
            const baseUrl = (process.env.SILICONFLOW_BASE_URL || 'https://api.siliconflow.cn/v1').replace(/\/+$/, '');
            const model = (process.env.STT_SILICONFLOW_MODEL || 'FunAudioLLM/SenseVoiceSmall').trim();
            return { name: 'siliconflow', endpoint: `${baseUrl}/audio/transcriptions`, apiKey, model };
        }

        if (provider === 'zhipu') {
            const apiKey = (process.env.ZHIPU_API_KEY || '').trim();
            if (!apiKey) return null;
            const baseUrl = (process.env.ZHIPU_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
            const model = (process.env.STT_ZHIPU_MODEL || 'glm-asr-2512').trim();
            return { name: 'zhipu', endpoint: `${baseUrl}/audio/transcriptions`, apiKey, model };
        }

        // local：预留给本地 FunASR / GLM-ASR-Nano-2512 / Faster-Whisper OpenAI 兼容服务
        const localUrl = (process.env.STT_LOCAL_URL || '').trim().replace(/\/+$/, '');
        if (!localUrl) return null;
        const endpoint = localUrl.endsWith('/audio/transcriptions') ? localUrl : `${localUrl}/audio/transcriptions`;
        const model = (process.env.STT_LOCAL_MODEL || 'iic/SenseVoiceSmall').trim();
        const apiKey = (process.env.STT_LOCAL_API_KEY || '').trim();
        return { name: 'local', endpoint, apiKey, model };
    }

    private buildCandidateChain(requested?: string): ProviderConfig[] {
        const primaryName =
            this.normalizeProvider(requested) ||
            this.normalizeProvider(process.env.STT_PROVIDER) ||
            'siliconflow';

        const order: SttProviderName[] = [primaryName];
        // 指定了明确 provider 时不强制乱切，未指定时按 siliconflow <-> zhipu 互相兜底
        if (!requested || !this.normalizeProvider(requested)) {
            const fallbackOrder: SttProviderName[] = ['siliconflow', 'zhipu', 'local'];
            for (const name of fallbackOrder) {
                if (ALLOWED_PROVIDERS.has(name) && !order.includes(name)) {
                    order.push(name);
                }
            }
        }

        return order.map(name => this.resolveConfig(name)).filter((cfg): cfg is ProviderConfig => cfg !== null);
    }

    private async callOpenAiTranscription(
        cfg: ProviderConfig,
        buffer: Buffer,
        filename: string,
        mimetype: string,
    ): Promise<string> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

        try {
            const form = new FormData();
            const blob = new Blob([new Uint8Array(buffer)], { type: mimetype || 'audio/wav' });
            form.append('file', blob, filename || 'voice.wav');
            form.append('model', cfg.model);

            const headers: Record<string, string> = {};
            if (cfg.apiKey) {
                headers.Authorization = `Bearer ${cfg.apiKey}`;
            }

            const resp = await fetch(cfg.endpoint, {
                method: 'POST',
                headers,
                body: form,
                signal: controller.signal,
            });

            const rawText = await resp.text();
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}: ${rawText.slice(0, 200)}`);
            }

            let parsed: any;
            try {
                parsed = JSON.parse(rawText);
            } catch {
                return rawText.trim();
            }

            return String(parsed?.text ?? parsed?.data?.text ?? '').trim();
        } catch (err: any) {
            if (err?.name === 'AbortError') {
                throw new Error(`请求超时（>${DEFAULT_TIMEOUT_MS / 1000}s）`);
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    async transcribe(input: SttTranscribeInput): Promise<SttTranscribeResult> {
        const buffer = input?.buffer;
        if (!buffer || buffer.length === 0) {
            throw new BadRequestException('未接收到有效音频数据');
        }
        if (buffer.length > MAX_AUDIO_BYTES) {
            throw new BadRequestException('音频文件过大（上限 15MB）');
        }

        const chain = this.buildCandidateChain(input?.provider);
        if (chain.length === 0) {
            throw new ServiceUnavailableException(
                '未配置可用的语音识别服务（请在环境变量中设置 SILICONFLOW_API_KEY、ZHIPU_API_KEY 或 STT_LOCAL_URL）',
            );
        }

        const filename = input.originalname || 'voice.wav';
        const mimetype = input.mimetype || 'audio/wav';
        const errors: string[] = [];

        for (let i = 0; i < chain.length; i++) {
            const cfg = chain[i];
            const start = Date.now();
            try {
                const text = await this.callOpenAiTranscription(cfg, buffer, filename, mimetype);
                const elapsedMs = Date.now() - start;
                this.logger.log(
                    `🎤 [RouteSTT] ${cfg.name}/${cfg.model} 完成 (${elapsedMs}ms, ${buffer.length}B${i > 0 ? ', fallback' : ''}) -> "${text}"`,
                );
                return {
                    text,
                    provider: cfg.name,
                    model: cfg.model,
                    elapsedMs,
                    fallbackUsed: i > 0,
                };
            } catch (err: any) {
                const msg = err?.message || String(err);
                errors.push(`${cfg.name}: ${msg}`);
                this.logger.warn(`⚠️ [RouteSTT] ${cfg.name}/${cfg.model} 失败: ${msg}`);
            }
        }

        throw new ServiceUnavailableException(`语音识别失败：${errors.join(' | ')}`);
    }
}
