import * as fs from 'fs';
import * as path from 'path';

/**
 * 🤖 AI 智能体统一大模型驱动 Hook / 工具函数 (类似于 Vue3 的 useXxx 组合式函数)
 * 封装：统一多提供商适配 (智谱 GLM-4 / 本地 Ollama)、自动超时与降级容错、JSON 安全解析清洗与结构化日志
 */

export interface LlmCallOptions {
    temperature?: number;
    timeoutMs?: number;
    model?: string;
    preferredProvider?: 'zhipu' | 'ollama' | 'deepseek' | 'openai';
    keepAlive?: string | number;
    onToken?: (delta: string, accumulated: string) => void;
    onReasoning?: (delta: string, accumulated: string) => void;
    signal?: AbortSignal;
}

export interface LlmToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: Record<string, any>;
    };
}

export interface LlmToolCall {
    id: string;
    name: string;
    arguments: Record<string, any>;
}

export interface LlmChatMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export interface LlmToolCallOptions {
    temperature?: number;
    timeoutMs?: number;
    model?: string;
    preferredProvider?: 'zhipu' | 'deepseek' | 'openai';
    toolChoice?: 'auto' | 'none' | 'required';
    signal?: AbortSignal;
}

export interface LlmToolCallResponse {
    content: string;
    toolCalls: LlmToolCall[];
    provider: string;
    model: string;
    durationMs: number;
}

export interface UseAgentLlmReturn {
    callModelApi: (systemPrompt: string, userPrompt: string, options?: LlmCallOptions) => Promise<string>;
    callModelWithTools: (
        messages: LlmChatMessage[],
        tools: LlmToolDefinition[],
        options?: LlmToolCallOptions,
    ) => Promise<LlmToolCallResponse>;
    callZhipuDirect: (systemPrompt: string, userPrompt: string, options?: LlmCallOptions) => Promise<string>;
    callOllamaDirect: (systemPrompt: string, userPrompt: string, options?: LlmCallOptions) => Promise<string>;
    callDeepseekDirect: (systemPrompt: string, userPrompt: string, options?: LlmCallOptions) => Promise<string>;
    parseModelJson: <T = any>(rawText: string) => T;
    cleanJsonOutput: (rawText: string) => string;
    getOllamaBaseUrl: () => string;
}

/**
 * 组合式大模型调用 Hook: useAgentLlm
 * @param roleTag 当前调用的智能体角色标签 (用于日志标识，如 "发票初审专员" 或 "部门预算管控专员")
 */
export function useAgentLlm(roleTag: string = 'AI智能体'): UseAgentLlmReturn {
    /**
     * 实时读取最新的环境变量 (即使不重启 Node 进程，修改 .env.development 也能立刻生效！)
     */
    function getFreshEnv(key: string, defaultVal: string = ''): string {
        try {
            const envFile = `.env.${process.env.NODE_ENV || 'development'}`;
            const envPath = path.resolve(process.cwd(), envFile);
            if (fs.existsSync(envPath)) {
                const content = fs.readFileSync(envPath, 'utf8');
                const match = content.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'm'));
                if (match && match[1] !== undefined) {
                    return match[1].trim().replace(/^['"]|['"]$/g, '');
                }
            }
        } catch (e) {
            // 忽略文件读取异常，降级到 process.env
        }
        return process.env[key] || defaultVal;
    }

    /**
     * 获取 Ollama 地址并标准化
     */
    function getOllamaBaseUrl(): string {
        let host = getFreshEnv('OLLAMA_CLIENT_HOST') || getFreshEnv('OLLAMA_HOST') || getFreshEnv('AI_BD_BASE_URL') || 'http://127.0.0.1:11434';
        if (host === '0.0.0.0' || host === '::') {
            host = 'http://127.0.0.1:11434';
        }
        if (!host.startsWith('http://') && !host.startsWith('https://')) {
            host = `http://${host}`;
        }
        if (!/:\d+$/.test(host)) {
            host = `${host}:11434`;
        }
        return host.replace(/\/+$/, '');
    }

    /**
     * 归一化 OpenAI / 中转站聊天补全端点（兼容根域名、/v1、/v4 及完整 /chat/completions）
     */
    function resolveOpenAiChatEndpoint(rawBaseUrl: string, defaultBaseUrl: string): string {
        const clean = (rawBaseUrl || defaultBaseUrl).trim().replace(/\/+$/, '');
        if (/\/chat\/completions$/i.test(clean)) {
            return clean;
        }
        if (/\/v\d+$/i.test(clean)) {
            return `${clean}/chat/completions`;
        }
        return `${clean}/v1/chat/completions`;
    }

    function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
            }
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            const onAbort = () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    function isRateLimitError(err: any): boolean {
        const msg = String(err?.message || err || '');
        return /\b429\b/.test(msg) || msg.includes('"code":"1305"') || msg.includes('访问量过大');
    }

    /**
     * 通用 OpenAI 兼容 Chat Completions 调用器（统一支持智谱 / DeepSeek / 中转站流式与非流式）
     */
    async function requestOpenAiChatCompletion(params: {
        providerLabel: string;
        endpointUrl: string;
        apiKey: string;
        modelName: string;
        timeoutMs: number;
        systemPrompt: string;
        userPrompt: string;
        options?: LlmCallOptions;
    }): Promise<string> {
        const { providerLabel, endpointUrl, apiKey, modelName, timeoutMs, systemPrompt, userPrompt, options } = params;
        const enableStream = typeof options?.onToken === 'function';

        console.log(`🌐 [useAgentLlm:${roleTag}] 正在发起 ${providerLabel} 调用 -> 模型: ${modelName} (模式: ${enableStream ? 'SSE流式' : '直出'}, 超时: ${timeoutMs / 1000}秒)`);
        const startTime = Date.now();

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        const onExternalAbort = () => controller.abort();
        options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

        try {
            const response = await fetch(endpointUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`,
                },
                body: JSON.stringify({
                    model: modelName,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userPrompt },
                    ],
                    temperature: options?.temperature ?? 0.1,
                    stream: enableStream,
                }),
                signal: controller.signal,
            });

            if (!response.ok) {
                const errText = await response.text().catch(() => '');
                throw new Error(`${providerLabel} API 响应错误: ${response.status} - ${errText}`);
            }

            let fullContent = '';
            let fullReasoning = '';
            if (enableStream && response.body) {
                const reader = response.body.getReader();
                const decoder = new TextDecoder('utf-8');
                let buffer = '';

                const consumeLine = (line: string) => {
                    const trimmed = line.trim();
                    if (!trimmed || !trimmed.startsWith('data:')) return;
                    const dataStr = trimmed.slice(5).trim();
                    if (!dataStr || dataStr === '[DONE]') return;
                    try {
                        const chunk = JSON.parse(dataStr);
                        const reasoningDelta = chunk?.choices?.[0]?.delta?.reasoning_content || '';
                        if (reasoningDelta) {
                            fullReasoning += reasoningDelta;
                            options?.onReasoning?.(reasoningDelta, fullReasoning);
                        }
                        const delta = chunk?.choices?.[0]?.delta?.content || '';
                        if (delta) {
                            fullContent += delta;
                            options?.onToken?.(delta, fullContent);
                        }
                    } catch {
                        // 忽略半截 JSON 分片
                    }
                };

                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        if (buffer.trim()) {
                            buffer.split(/\r?\n/).forEach(consumeLine);
                        }
                        break;
                    }
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split(/\r?\n/);
                    buffer = lines.pop() || '';
                    lines.forEach(consumeLine);
                }
            } else {
                const data: any = await response.json();
                fullContent = data.choices?.[0]?.message?.content || '';
            }

            clearTimeout(timeoutId);
            const duration = Date.now() - startTime;

            console.log(`\n==================== 🤖 [${roleTag} ${providerLabel} 思考与决策原话 (耗时: ${duration}ms)] ====================`);
            console.log(fullContent.trim());
            console.log(`==================================================================================\n`);

            return fullContent;
        } catch (error: any) {
            clearTimeout(timeoutId);
            if (options?.signal?.aborted) {
                throw error;
            }
            if (error?.name === 'AbortError' || error?.message?.includes('aborted')) {
                throw new Error(`${providerLabel}模型 [${modelName}] 推理超时 (超过 ${timeoutMs / 1000}秒)`);
            }
            throw error;
        } finally {
            options?.signal?.removeEventListener('abort', onExternalAbort);
        }
    }

    /**
     * 直接调用智谱 AI (内置 429/1305 1.5s 退避重试 + 自动切回备用 glm-4-flash 并发池)
     */
    async function callZhipuDirect(systemPrompt: string, userPrompt: string, options?: LlmCallOptions): Promise<string> {
        const apiKey = getFreshEnv('ZHIPU_API_KEY') || '6c13192ca1df4e8d8f4ab2f5caa0011f.0xI3XkLDeFX6U4qA';
        const primaryModel = options?.model || getFreshEnv('AI_ZP_DEFAULT_MODEL') || 'glm-4-flash';
        const fallbackModel = getFreshEnv('AI_ZP_FALLBACK_MODEL') || 'glm-4-flash';
        const timeoutMs = options?.timeoutMs || 40000;
        const endpointUrl = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';

        try {
            return await requestOpenAiChatCompletion({
                providerLabel: '智谱',
                endpointUrl,
                apiKey,
                modelName: primaryModel,
                timeoutMs,
                systemPrompt,
                userPrompt,
                options,
            });
        } catch (firstErr: any) {
            if (options?.signal?.aborted || !isRateLimitError(firstErr)) {
                throw firstErr;
            }

            console.warn(`⏳ [useAgentLlm:${roleTag}] 智谱 [${primaryModel}] 触发 429/1305 限流，等待 1.5s 后自动重试...`);
            await waitWithAbort(1500, options?.signal);

            try {
                return await requestOpenAiChatCompletion({
                    providerLabel: '智谱(退避重试)',
                    endpointUrl,
                    apiKey,
                    modelName: primaryModel,
                    timeoutMs,
                    systemPrompt,
                    userPrompt,
                    options,
                });
            } catch (retryErr: any) {
                if (options?.signal?.aborted || !isRateLimitError(retryErr) || primaryModel === fallbackModel) {
                    throw retryErr;
                }
                console.warn(`🔄 [useAgentLlm:${roleTag}] 智谱 [${primaryModel}] 仍拥堵，自动切换至备用并发池 [${fallbackModel}]...`);
                return await requestOpenAiChatCompletion({
                    providerLabel: '智谱(备用池)',
                    endpointUrl,
                    apiKey,
                    modelName: fallbackModel,
                    timeoutMs,
                    systemPrompt,
                    userPrompt,
                    options,
                });
            }
        }
    }

    /**
     * 直接调用本地 / 远程 Ollama - 支持流式与非流式双模式
     */
    async function callOllamaDirect(systemPrompt: string, userPrompt: string, options?: LlmCallOptions): Promise<string> {
        const ollamaHost = getOllamaBaseUrl();
        const modelName = options?.model || getFreshEnv('AI_BD_DEFAULT_MODEL') || 'gemma3:4b';
        const timeoutMs = options?.timeoutMs || Number(getFreshEnv('AI_OLLAMA_TIMEOUT_MS')) || 120000;
        const enableStream = typeof options?.onToken === 'function';

        console.log(`🌐 [useAgentLlm:${roleTag}] 正在发起本地 Ollama 调用 -> 地址: ${ollamaHost}, 模型: ${modelName} (模式: ${enableStream ? '流式' : '直出'}, 超时: ${timeoutMs / 1000}秒)`);
        const startTime = Date.now();
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        const onExternalAbort = () => controller.abort();
        options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

        const keepAlive = options?.keepAlive || getFreshEnv('AI_OLLAMA_KEEP_ALIVE') || '5m';
        const numCtx = Number(getFreshEnv('AI_OLLAMA_NUM_CTX')) || 2048;

        try {
            const response = await fetch(`${ollamaHost}/api/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: modelName,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userPrompt },
                    ],
                    stream: enableStream,
                    keep_alive: keepAlive === '0' ? 0 : keepAlive,
                    options: {
                        temperature: options?.temperature ?? 0.1,
                        num_ctx: numCtx, // 🌟 动态上下文窗口 (推荐 >= 4096 防止长单据推理截断)
                        num_predict: 2048, // 🌟 允许生成的最大 token 数，确保完整输出完整 JSON
                    },
                }),
                signal: controller.signal,
            });

            if (!response.ok) {
                const errDetail = await response.text().catch(() => '');
                throw new Error(`Ollama 响应错误: ${response.status} ${response.statusText} ${errDetail ? `(${errDetail.trim()})` : ''}`);
            }

            let fullContent = '';
            if (enableStream && response.body) {
                const reader = response.body.getReader();
                const decoder = new TextDecoder('utf-8');
                let buffer = '';

                const consumeLine = (line: string) => {
                    const trimmed = line.trim();
                    if (!trimmed) return;
                    try {
                        const chunk = JSON.parse(trimmed);
                        const delta = chunk?.message?.content || '';
                        if (delta) {
                            fullContent += delta;
                            options?.onToken?.(delta, fullContent);
                        }
                    } catch {
                        // 忽略半截 NDJSON 行
                    }
                };

                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        if (buffer.trim()) {
                            buffer.split(/\r?\n/).forEach(consumeLine);
                        }
                        break;
                    }
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split(/\r?\n/);
                    buffer = lines.pop() || '';
                    lines.forEach(consumeLine);
                }
            } else {
                const data: any = await response.json();
                fullContent = data.message?.content || '';
            }

            clearTimeout(timeoutId);
            const duration = Date.now() - startTime;

            console.log(`\n==================== 🤖 [${roleTag} 本地Ollama 思考与决策原话 (耗时: ${duration}ms)] ====================`);
            console.log(fullContent.trim());
            console.log(`==================================================================================\n`);

            return fullContent;
        } catch (error) {
            clearTimeout(timeoutId);
            if (options?.signal?.aborted) {
                throw error;
            }
            if (error.name === 'AbortError' || error.message?.includes('aborted')) {
                throw new Error(`Ollama 模型 [${modelName}] 推理超时 (超过 ${timeoutMs / 1000}秒)`);
            }
            throw error;
        } finally {
            options?.signal?.removeEventListener('abort', onExternalAbort);
        }
    }

    /**
     * 通用 OpenAI 兼容 / DeepSeek 中转站调用器（支持任意中转地址自动补全 /v1/chat/completions）
     */
    async function callDeepseekDirect(systemPrompt: string, userPrompt: string, options?: LlmCallOptions): Promise<string> {
        const apiKey = getFreshEnv('DEEPSEEK_API_KEY') || getFreshEnv('OPENAI_API_KEY');
        if (!apiKey) {
            throw new Error('未配置 DEEPSEEK_API_KEY / OPENAI_API_KEY，请在环境变量文件中补充后再使用中转站通道');
        }
        const rawBaseUrl = getFreshEnv('DEEPSEEK_BASE_URL') || getFreshEnv('OPENAI_BASE_URL') || 'https://api.deepseek.com';
        const endpointUrl = resolveOpenAiChatEndpoint(rawBaseUrl, 'https://api.deepseek.com');
        const modelName = options?.model || getFreshEnv('AI_DEEPSEEK_DEFAULT_MODEL') || getFreshEnv('OPENAI_MODEL') || 'deepseek-chat';
        const timeoutMs = options?.timeoutMs || 60000;

        return await requestOpenAiChatCompletion({
            providerLabel: 'DeepSeek/中转站',
            endpointUrl,
            apiKey,
            modelName,
            timeoutMs,
            systemPrompt,
            userPrompt,
            options,
        });
    }

    /**
     * 统一大模型分发入口 (优先遵循 MODEL_PROVIDER，支持自动降级)
     */
    async function callModelApi(systemPrompt: string, userPrompt: string, options?: LlmCallOptions): Promise<string> {
        // 实时从 .env.development 读取 MODEL_PROVIDER，秒级热响应！
        const provider = (options?.preferredProvider || getFreshEnv('MODEL_PROVIDER') || 'zhipu').toLowerCase();
        const zhipuKey = getFreshEnv('ZHIPU_API_KEY') || '6c13192ca1df4e8d8f4ab2f5caa0011f.0xI3XkLDeFX6U4qA';
        const relayOrDeepseekKey = getFreshEnv('DEEPSEEK_API_KEY') || getFreshEnv('OPENAI_API_KEY');

        let result = '';

        if ((provider === 'deepseek' || provider === 'openai') && relayOrDeepseekKey) {
            try {
                result = await callDeepseekDirect(systemPrompt, userPrompt, options);
            } catch (dsErr) {
                if (options?.signal?.aborted) throw dsErr;
                console.warn(`⚠️ [useAgentLlm:${roleTag}] DeepSeek/中转站 调用异常 (${dsErr.message})，正在降级到智谱 GLM:`, dsErr);
                result = await callZhipuDirect(systemPrompt, userPrompt, options);
            }
        } else if (provider === 'ollama') {
            try {
                result = await callOllamaDirect(systemPrompt, userPrompt, options);
            } catch (ollamaErr) {
                if (options?.signal?.aborted) throw ollamaErr;
                if (zhipuKey) {
                    console.warn(`⚠️ [useAgentLlm:${roleTag}] Ollama 调用异常 (${ollamaErr.message})，正在尝试降级到智谱 GLM:`, ollamaErr);
                    result = await callZhipuDirect(systemPrompt, userPrompt, options);
                } else {
                    throw ollamaErr;
                }
            }
        } else {
            // 🌟 选项 B: 优先使用智谱 AI (GLM-4 / GLM-4-flash) 流式！
            if (zhipuKey) {
                try {
                    result = await callZhipuDirect(systemPrompt, userPrompt, options);
                } catch (zhipuErr) {
                    if (options?.signal?.aborted) throw zhipuErr;
                    console.warn(`⚠️ [useAgentLlm:${roleTag}] 智谱模型调用异常 (${zhipuErr.message})，正在尝试降级到本地 Ollama:`, zhipuErr);
                    result = await callOllamaDirect(systemPrompt, userPrompt, options);
                }
            } else {
                result = await callOllamaDirect(systemPrompt, userPrompt, options);
            }
        }

        return result;
    }

    /**
     * 提取纯净 JSON 字符串
     */
    function cleanJsonOutput(rawText: string): string {
        let clean = (rawText || '').trim();
        clean = clean.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();

        const firstBrace = clean.indexOf('{');
        if (firstBrace !== -1) {
            clean = clean.substring(firstBrace);
        }

        // 🌟 1. 容错修复未闭合的字符串 (Unterminated String)
        // 统计未转义双引号数量，如果是奇数，说明结尾被截断在字符串内部，自动补齐闭合双引号
        const quotesCount = (clean.match(/(?<!\\)"/g) || []).length;
        if (quotesCount % 2 !== 0) {
            clean += '"';
        }

        // 🌟 2. 去除暴露在末尾的悬空逗号
        clean = clean.replace(/,\s*$/, '');

        // 🌟 3. 自动补齐缺失闭合中括号
        const openBrackets = (clean.match(/\[/g) || []).length;
        const closeBrackets = (clean.match(/\]/g) || []).length;
        if (openBrackets > closeBrackets) {
            clean += ']'.repeat(openBrackets - closeBrackets);
        }

        // 🌟 4. 自动补齐缺失闭合大括号
        const openBraces = (clean.match(/\{/g) || []).length;
        const closeBraces = (clean.match(/\}/g) || []).length;
        if (openBraces > closeBraces) {
            clean += '}'.repeat(openBraces - closeBraces);
        }

        return clean;
    }

    /**
     * 解析模型输出 JSON，具有强容错性并自动保底关键审计字段
     */
    function parseModelJson<T = any>(rawText: string): T {
        let clean = cleanJsonOutput(rawText);
        let parsed: any;

        try {
            parsed = JSON.parse(clean);
        } catch (e) {
            // 二次容错：去除尾部多余逗号
            try {
                clean = clean.replace(/,\s*([\}\]])/g, '$1');
                parsed = JSON.parse(clean);
            } catch (err2) {
                console.warn(`⚠️ [useAgentLlm:${roleTag}] JSON解析语法错误:`, err2.message);
                throw err2;
            }
        }

        // 🌟 核心防崩卫语句：无论大模型是否输出 anomalyList，保证其必然为数组，杜绝 "Cannot read properties of undefined (reading 'some')"
        if (parsed && typeof parsed === 'object') {
            if (!Array.isArray(parsed.anomalyList)) {
                parsed.anomalyList = [];
            }
            if (!Array.isArray(parsed.suggestions)) {
                parsed.suggestions = parsed.suggestions ? [String(parsed.suggestions)] : [];
            }
            if (typeof parsed.complianceScore !== 'number') {
                parsed.complianceScore = Number(parsed.complianceScore) || (parsed.pass ? 95 : 60);
            }
            if (typeof parsed.pass !== 'boolean') {
                parsed.pass = parsed.complianceScore >= 80;
            }
            if (!parsed.summary) {
                parsed.summary = 'AI智能审查完成';
            }
        }

        return parsed as T;
    }

    /**
     * 通用 OpenAI 兼容 Tool Calling 调用器（支持 DeepSeek / 中转站 / 智谱 GLM-4 原生 tools）
     */
    async function requestOpenAiToolCall(params: {
        providerLabel: string;
        endpointUrl: string;
        apiKey: string;
        modelName: string;
        timeoutMs: number;
        messages: LlmChatMessage[];
        tools: LlmToolDefinition[];
        options?: LlmToolCallOptions;
    }): Promise<LlmToolCallResponse> {
        const { providerLabel, endpointUrl, apiKey, modelName, timeoutMs, messages, tools, options } = params;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        const onExternalAbort = () => controller.abort();
        options?.signal?.addEventListener('abort', onExternalAbort, { once: true });
        const startTime = Date.now();

        try {
            const response = await fetch(endpointUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify({
                    model: modelName,
                    messages,
                    tools,
                    tool_choice: options?.toolChoice ?? 'auto',
                    temperature: options?.temperature ?? 0.05,
                    stream: false,
                }),
                signal: controller.signal,
            });

            if (!response.ok) {
                const errText = await response.text().catch(() => '');
                throw new Error(`${providerLabel} ToolCall API 响应错误: ${response.status} - ${errText}`);
            }

            const data: any = await response.json();
            const msg = data?.choices?.[0]?.message || {};
            const rawContent = typeof msg.content === 'string' ? msg.content.trim() : '';
            const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
            const toolCalls: LlmToolCall[] = [];

            for (const tc of rawCalls) {
                const name = tc?.function?.name;
                if (typeof name !== 'string' || !name.trim()) continue;
                const rawArgs = tc?.function?.arguments;
                let parsedArgs: Record<string, any> = {};
                if (typeof rawArgs === 'string' && rawArgs.trim()) {
                    try {
                        const obj = JSON.parse(rawArgs);
                        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                            parsedArgs = obj;
                        }
                    } catch {
                        console.warn(`⚠️ [useAgentLlm:${roleTag}] 跳过参数 JSON 非法的 tool_call: ${name}`);
                        continue;
                    }
                } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
                    parsedArgs = rawArgs;
                }
                toolCalls.push({
                    id: String(tc?.id || `call_${toolCalls.length}`),
                    name: name.trim(),
                    arguments: parsedArgs,
                });
            }

            const durationMs = Date.now() - startTime;
            const callSummary = toolCalls.length
                ? toolCalls.map(c => `${c.name}(${JSON.stringify(c.arguments).slice(0, 120)})`).join(', ')
                : '(无工具调用/直出回复)';
            console.log(`🔧 [useAgentLlm:${roleTag}] ${providerLabel}/${modelName} ToolCall 完成 (${durationMs}ms) -> ${callSummary}`);

            return {
                content: rawContent,
                toolCalls,
                provider: providerLabel,
                model: modelName,
                durationMs,
            };
        } catch (err: any) {
            if (options?.signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }
            if (err?.name === 'AbortError') {
                throw new Error(`${providerLabel}模型 [${modelName}] ToolCall 超时 (超过 ${timeoutMs / 1000}秒)`);
            }
            throw err;
        } finally {
            clearTimeout(timeoutId);
            options?.signal?.removeEventListener('abort', onExternalAbort);
        }
    }

    async function callModelWithTools(
        messages: LlmChatMessage[],
        tools: LlmToolDefinition[],
        options?: LlmToolCallOptions,
    ): Promise<LlmToolCallResponse> {
        const provider = (options?.preferredProvider || getFreshEnv('MODEL_PROVIDER') || 'zhipu').toLowerCase();
        const timeoutMs = options?.timeoutMs || 40000;
        const relayOrDeepseekKey = getFreshEnv('DEEPSEEK_API_KEY') || getFreshEnv('OPENAI_API_KEY');
        const zhipuKey = getFreshEnv('ZHIPU_API_KEY');

        const runDeepseek = async () => {
            if (!relayOrDeepseekKey) {
                throw new Error('未配置 DEEPSEEK_API_KEY / OPENAI_API_KEY');
            }
            const rawBaseUrl = getFreshEnv('DEEPSEEK_BASE_URL') || getFreshEnv('OPENAI_BASE_URL') || 'https://api.deepseek.com';
            const endpointUrl = resolveOpenAiChatEndpoint(rawBaseUrl, 'https://api.deepseek.com');
            const modelName = options?.model || getFreshEnv('AI_DEEPSEEK_DEFAULT_MODEL') || getFreshEnv('OPENAI_MODEL') || 'deepseek-chat';
            return requestOpenAiToolCall({
                providerLabel: 'deepseek',
                endpointUrl,
                apiKey: relayOrDeepseekKey,
                modelName,
                timeoutMs,
                messages,
                tools,
                options,
            });
        };

        const runZhipu = async () => {
            if (!zhipuKey) {
                throw new Error('未配置 ZHIPU_API_KEY');
            }
            const modelName = options?.model || getFreshEnv('AI_ZP_DEFAULT_MODEL') || 'glm-4-flash';
            return requestOpenAiToolCall({
                providerLabel: 'zhipu',
                endpointUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
                apiKey: zhipuKey,
                modelName,
                timeoutMs,
                messages,
                tools,
                options,
            });
        };

        if (provider === 'deepseek' || provider === 'openai') {
            try {
                return await runDeepseek();
            } catch (dsErr: any) {
                if (options?.signal?.aborted || !zhipuKey) throw dsErr;
                console.warn(`⚠️ [useAgentLlm:${roleTag}] DeepSeek ToolCall 异常 (${dsErr.message})，降级智谱`);
                return await runZhipu();
            }
        }

        if (zhipuKey) {
            return await runZhipu();
        }
        return await runDeepseek();
    }

    return {
        callModelApi,
        callModelWithTools,
        callZhipuDirect,
        callOllamaDirect,
        callDeepseekDirect,
        parseModelJson,
        cleanJsonOutput,
        getOllamaBaseUrl,
    };
}
