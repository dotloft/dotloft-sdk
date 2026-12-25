import type { CancelledUsage, RecordedUsage, UsageAvailability, UsageReport } from './wire.ts';

const FIRST_RETRY_DELAY_MS = 200;

export class DotloftHttpError extends Error {
    readonly status: number;
    readonly code: string | null;
    /** Dotloft への問い合わせに使う要求番号。 */
    readonly requestId: string | null;
    /** 次に送るまで待つ秒数。Dotloft が指定しなければ null。 */
    readonly retryAfter: number | null;

    constructor(status: number, code: string | null, requestId: string | null, retryAfter: number | null) {
        super(code ?? 'HTTP ' + status);
        this.name = 'DotloftHttpError';
        this.status = status;
        this.code = code;
        this.requestId = requestId;
        this.retryAfter = retryAfter;
    }
}

/** 入力に誤りがあり、Dotloft に送らなかった。 */
export class DotloftInputError extends TypeError {
    constructor(message: string) {
        super(message);
        this.name = 'DotloftInputError';
    }
}

/** 同じ内容で送り直しても受け付けられない要求なら true。入力の誤りで送らなかったときも true。届かなかったときや、408・429・5xx なら false。 */
export function isRejected(error: unknown): error is DotloftHttpError | DotloftInputError {
    return error instanceof DotloftInputError || error instanceof DotloftHttpError
        && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

export interface ClientOptions {
    /** API の接続先。省略すると本番の `https://platform.dotloft.dev`。 */
    origin?: string;
    /** 同意画面の接続先。省略すると本番の `https://dashboard.dotloft.dev`。 */
    dashboardOrigin?: string;
    apiKey: string;
    fetch?: typeof globalThis.fetch;
    /** 残高確認・利用報告・取り消しを、通信の失敗・429・5xx のときに送り直す回数。省略すると2回。429 のときは、Dotloft が指定した秒数だけ待ってから送り直す。 */
    maxRetries?: number;
}

export interface CallOptions {
    /** 呼び出しを中断する。 */
    signal?: AbortSignal;
}

function base64Url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

const randomValue = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

function wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const abort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', abort, { once: true });
    });
}

export class DotloftClient {
    private readonly origin: string;
    private readonly dashboardOrigin: string;
    private readonly apiKey: string;
    private readonly fetch: typeof globalThis.fetch | undefined;
    private readonly maxRetries: number;

    constructor({ origin = 'https://platform.dotloft.dev', dashboardOrigin = 'https://dashboard.dotloft.dev',
        apiKey, fetch, maxRetries = 2 }: ClientOptions) {
        if (!apiKey) throw new TypeError('apiKey is required');
        if (!Number.isInteger(maxRetries) || maxRetries < 0)
            throw new TypeError('maxRetries must be a non-negative integer');
        this.origin = origin;
        this.dashboardOrigin = dashboardOrigin;
        this.apiKey = apiKey;
        this.fetch = fetch;
        this.maxRetries = maxRetries;
    }

    private async send(path: string, body: string, signal?: AbortSignal): Promise<string> {
        const timeout = AbortSignal.timeout(10_000);
        const response = await (this.fetch ?? globalThis.fetch).call(globalThis, new URL(path, this.origin), {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.apiKey },
            body, redirect: 'manual',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (response.ok) return response.text();
        const isJson = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
        if (!isJson) void response.body?.cancel().catch(() => undefined);
        const payload: unknown = isJson ? await response.json().catch(() => null) : null;
        const code = payload && typeof payload === 'object' && 'error' in payload &&
            typeof payload.error === 'string' ? payload.error : null;
        const retryAfter = response.headers.get('Retry-After');
        throw new DotloftHttpError(response.status, code, response.headers.get('Request-Id'),
            retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : null);
    }

    private async sendWithRetries(path: string, body: string, signal?: AbortSignal): Promise<string> {
        for (let retries = 0; ; retries++) {
            try {
                return await this.send(path, body, signal);
            } catch (error) {
                signal?.throwIfAborted();
                const reply = error instanceof DotloftHttpError ? error : null;
                const temporary = reply === null || reply.status === 429 || reply.status >= 500;
                if (!temporary || retries >= this.maxRetries) throw error;
                await wait(reply?.status === 429 && reply.retryAfter !== null
                    ? reply.retryAfter * 1000 : FIRST_RETRY_DELAY_MS * 2 ** retries, signal);
            }
        }
    }

    private async post<T>(path: string, input: object, { signal }: CallOptions = {}): Promise<T> {
        const missing = Object.entries(input).find(([, value]) => value === undefined);
        if (missing) throw new DotloftInputError(missing[0] + ' must not be undefined');
        return JSON.parse(await this.sendWithRetries(path, JSON.stringify(input), signal)) as T;
    }

    /** 利用者のブラウザーを url に転送し、state と codeVerifier は戻ってくるまで利用者のセッションに保存します。 */
    async startConnection({ clientId, redirectUri }: { clientId: string; redirectUri: string }):
        Promise<{ url: string; state: string; codeVerifier: string }> {
        const state = randomValue(), codeVerifier = randomValue();
        const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
        const url = new URL('/oauth/authorize', this.dashboardOrigin);
        url.search = new URLSearchParams({
            client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state,
            code_challenge: base64Url(new Uint8Array(challenge)), code_challenge_method: 'S256',
        }).toString();
        return { url: url.href, state, codeVerifier };
    }

    /** 認可コードは1回しか使えないため、失敗しても送り直しません。連携 ID は連携するたびに変わります。 */
    async exchangeCode({ code, redirectUri, codeVerifier }: { code: string; redirectUri: string; codeVerifier: string },
        { signal }: CallOptions = {}): Promise<{ linkId: string }> {
        return JSON.parse(await this.send('/v1/connect', JSON.stringify({ code, redirectUri, codeVerifier }), signal)) as { linkId: string };
    }

    balance(input: { linkId: string; productId: string }, options?: CallOptions): Promise<UsageAvailability> {
        return this.post('/v1/balance', input, options);
    }

    reportUsage(input: UsageReport, options?: CallOptions): Promise<RecordedUsage> {
        return this.post('/v1/usage', input, options);
    }

    cancelUsage(usageId: string, options?: CallOptions): Promise<CancelledUsage> {
        return this.post('/v1/usage/cancel', { usageId }, options);
    }
}
