import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DotloftHttpError, DotloftClient, isRejected } from './index.ts';
import type { PricingKind } from './wire.ts';

const origin = 'https://example.test';
const options = { origin, apiKey: 'key' } as const;
const target = { linkId: 'dl_link_test', productId: 'model' };
const usage = { ...target, usageId: 'work', inputTokens: 25, outputTokens: 6 };

for (const cause of ['期限', 'キャンセル指定時の期限', '呼び出し元の中断']) {
    test('残高確認の本文を待つ間も' + cause + 'が効く', async t => {
        const deadline = new AbortController();
        const caller = new AbortController();
        t.mock.method(AbortSignal, 'timeout', (ms: number) => {
            assert.equal(ms, 10_000);
            return deadline.signal;
        });
        const client = new DotloftClient({ ...options, maxRetries: 0, fetch: async (_, init) => {
            const signal = init?.signal;
            assert.ok(signal);
            return new Response(new ReadableStream({
                pull(stream) {
                    signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
                    if (cause === '呼び出し元の中断') caller.abort();
                    else deadline.abort();
                },
            }));
        } });
        await assert.rejects(client.balance(target, cause === '期限' ? undefined : { signal: caller.signal }),
            { name: 'AbortError' });
    });
}

test('API キーが空か未設定ならクライアントを作れない', () => {
    for (const apiKey of ['', undefined!])
        assert.throws(() => new DotloftClient({ ...options, apiKey }), TypeError);
});

test('送り直す回数は0以上の整数だけを受け付ける', () => {
    for (const maxRetries of [-1, 0.5, NaN])
        assert.throws(() => new DotloftClient({ ...options, maxRetries }), TypeError);
});

test('isRejected は、送り直しても受け付けられない応答だけを見分ける', () => {
    const rejected = (status: number) => isRejected(new DotloftHttpError(status, null, null, null));
    for (const status of [400, 401, 403, 404, 409, 499]) assert.equal(rejected(status), true, String(status));
    for (const status of [302, 408, 429, 500, 503]) assert.equal(rejected(status), false, String(status));
    assert.equal(isRejected(new TypeError('connection lost')), false);
});

test('連携の開始は同意画面の URL と、照合に使う値を毎回作る', async () => {
    const connection = { clientId: 'client', redirectUri: 'https://service.example/callback?from=dotloft' };
    for (const dashboardOrigin of [undefined, 'http://127.0.0.1:9323']) {
        const client = new DotloftClient({ ...options, dashboardOrigin });
        const { url: href, state, codeVerifier } = await client.startConnection(connection);
        const url = new URL(href);
        assert.equal(url.origin + url.pathname, (dashboardOrigin ?? 'https://dashboard.dotloft.dev') + '/oauth/authorize');
        assert.deepEqual(Object.fromEntries(url.searchParams), {
            client_id: connection.clientId, redirect_uri: connection.redirectUri, response_type: 'code', state,
            code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: 'S256',
        });
        assert.match(codeVerifier, /^[A-Za-z0-9_-]{43}$/u);
        const next = await client.startConnection(connection);
        assert.notEqual(next.state, state);
        assert.notEqual(next.codeVerifier, codeVerifier);
    }
});

test('コードの交換・残高確認・利用報告・取り消しは、API キーと操作ごとの入力を送る', async t => {
    const requests: Request[] = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        return Response.json(request.url.endsWith('/v1/connect') ? { linkId: target.linkId } : {});
    });
    const sdk = new DotloftClient(options);
    const connection = { code: 'code', redirectUri: origin + '/cb', codeVerifier: 'verifier' };
    assert.deepEqual(await sdk.exchangeCode(connection), { linkId: target.linkId });
    const tokens = { ...target, usageId: 'tokens',
        inputTokens: 1, cacheHitTokens: 2, cacheWriteShortTokens: 3, cacheWriteLongTokens: 4, outputTokens: 5 };
    const total = { ...target, usageId: 'total', totalTokens: 15 };
    const quantity = { ...target, usageId: 'quantity', quantity: 3 };
    const withUnknownField = { ...usage, createdAt: 123 };
    await sdk.balance(target);
    for (const report of [tokens, total, quantity, withUnknownField]) await sdk.reportUsage(report);
    await sdk.cancelUsage(usage.usageId);

    assert.deepEqual(await Promise.all(requests.map(async request => [new URL(request.url).pathname, await request.json()])), [
        ['/v1/connect', connection],
        ['/v1/balance', target],
        ['/v1/usage', tokens],
        ['/v1/usage', total],
        ['/v1/usage', quantity],
        ['/v1/usage', withUnknownField],
        ['/v1/usage/cancel', { usageId: usage.usageId }],
    ]);
    assert.ok(requests.every(request => request.headers.get('authorization') === 'Bearer key'
        && request.headers.get('content-type') === 'application/json'
        && request.method === 'POST' && request.redirect === 'manual'));
});

test('値が undefined の項目があれば送らず、断られた要求として扱う', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
    const sdk = new DotloftClient(options);
    const { cachedTokens } = {} as { cachedTokens?: number };
    await assert.rejects(sdk.reportUsage({ ...usage, cacheHitTokens: cachedTokens }), isRejected);
    await assert.rejects(sdk.reportUsage({ ...usage, outputTokens: undefined }), isRejected);
    assert.equal(fetch.mock.callCount(), 0);
});

test('Workers が要求する受け手で組み込みの fetch を呼び出す', async t => {
    const reply = { balance: '0', currency: 'jpy', purchaseUrl: origin + '/buy/service', allowed: false, reason: 'insufficient_balance' };
    const fetch = t.mock.method(globalThis, 'fetch', async function (this: unknown) {
        assert.equal(this, globalThis);
        return Response.json(reply);
    });
    for (const client of [new DotloftClient(options), new DotloftClient({ ...options, fetch })])
        assert.deepEqual(await client.balance(target), reply);
});

test('429 以外の 4xx とリダイレクトは送り直さず、状態・コード・要求番号を返す', async t => {
    const responses = [
        Response.json({ error: 'usage_id_conflict' },
            { status: 409, headers: { 'Content-Type': 'Application/JSON; charset=utf-8', 'Request-Id': 'req_conflict' } }),
        Response.redirect('https://other.example/'),
        new Response(null, { status: 408 }),
        new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError('connection lost')); } }),
            { status: 401, headers: { 'Content-Type': 'application/json', 'Request-Id': 'req_unread' } }),
    ];
    t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
    const sdk = new DotloftClient(options);
    for (const expected of [
        { status: 409, code: 'usage_id_conflict', requestId: 'req_conflict' },
        { status: 302, code: null, requestId: null },
        { status: 408, code: null, requestId: null },
        { status: 401, code: null, requestId: 'req_unread' },
    ]) await assert.rejects(sdk.reportUsage(usage), error => {
        assert.ok(error instanceof DotloftHttpError);
        const { status, code, requestId } = error;
        assert.deepEqual({ status, code, requestId }, expected);
        return true;
    });
    assert.equal(responses.length, 0);
});

test('残高確認・利用報告・取り消しは、通信の失敗・429・5xx のときに同じ本文を2回まで送り直す', async t => {
    const disconnected = () => { throw new TypeError('connection lost'); };
    const responseLost = () =>
        new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('response lost')); } }));
    const limited = () => Response.json({ error: 'rate_limit' }, { status: 429 });
    const failed = () => Response.json({ error: 'internal_error' }, { status: 500 });
    const sdk = new DotloftClient(options);
    for (const [call, body, failures] of [
        [() => sdk.balance(target), target, [disconnected, responseLost]],
        [() => sdk.reportUsage(usage), usage, [limited, failed]],
        [() => sdk.cancelUsage('work'), { usageId: 'work' }, [failed, limited]],
    ] as const) {
        const bodies: unknown[] = [];
        const replies: (() => Response)[] = [...failures, () => Response.json({ received: true })];
        const fetch = t.mock.method(globalThis, 'fetch', async (_: RequestInfo | URL, init?: RequestInit) => {
            bodies.push(JSON.parse(String(init?.body)));
            return replies.shift()!();
        });
        assert.deepEqual(await call(), { received: true });
        assert.deepEqual(bodies, [body, body, body]);
        fetch.mock.restore();
    }
    const fetch = t.mock.method(globalThis, 'fetch', async () => failed());
    await assert.rejects(sdk.reportUsage(usage), { status: 500, code: 'internal_error' });
    assert.equal(fetch.mock.callCount(), 3);
});

for (const [status, expected] of [[429, [60_000, 60_000]], [504, [200, 400]]] as const) {
    test(`${status} に Retry-After があると${expected.join('・')}ミリ秒待って送り直し、使い切ったら秒数を呼び出し元に渡す`, async t => {
        const waits: unknown[] = [];
        t.mock.method(globalThis, 'setTimeout', (run: () => void, ms: number) => {
            waits.push(ms);
            queueMicrotask(run);
        });
        t.mock.method(globalThis, 'fetch', async () => new Response(null, { status, headers: { 'Retry-After': '60' } }));
        await assert.rejects(new DotloftClient(options).balance(target), { status, retryAfter: 60 });
        assert.deepEqual(waits, expected);
    });
}

test('送り直しは回数を変えられ、0なら1回で止まり、コードの交換と中断した呼び出しは送り直さない', async t => {
    const disconnected = new TypeError('接続切断');
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw disconnected; });
    for (const [maxRetries, calls] of [[0, 1], [1, 2]] as const) {
        await assert.rejects(new DotloftClient({ ...options, maxRetries }).reportUsage(usage), error => error === disconnected);
        assert.equal(fetch.mock.callCount(), calls);
        fetch.mock.resetCalls();
    }
    const sdk = new DotloftClient(options);
    await assert.rejects(sdk.exchangeCode({ code: 'code', redirectUri: origin, codeVerifier: 'verifier' }), error => error === disconnected);
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.resetCalls();
    await assert.rejects(sdk.balance(target, { signal: AbortSignal.abort() }));
    assert.equal(fetch.mock.callCount(), 1);
});

test('送り直しを待つ間に中断すると、待ち終わりを待たず、送り直さずに中断の理由を返す', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'internal_error' }, { status: 500 }));
    const caller = new AbortController();
    const reason = new Error('呼び出し元の中断');
    t.mock.method(globalThis, 'setTimeout', () => { queueMicrotask(() => caller.abort(reason)); });
    await assert.rejects(new DotloftClient(options).reportUsage(usage, { signal: caller.signal }), error => error === reason);
    assert.equal(fetch.mock.callCount(), 1);
});

test('HTML のエラー本文の破棄を待たずに HTTP ステータスで判定できる', async t => {
    const cancel = t.mock.fn(() => new Promise<void>(() => {}));
    t.mock.method(globalThis, 'fetch', async () =>
        new Response(new ReadableStream({ cancel }), { status: 502, headers: { 'Content-Type': 'text/html' } }));
    const sdk = new DotloftClient({ ...options, maxRetries: 0 });
    await assert.rejects(sdk.balance(target), error =>
        error instanceof DotloftHttpError && error.status === 502 && error.code === null);
    assert.equal(cancel.mock.callCount(), 1);
});

async function runUsageSample(t: TestContext, outcome: 'success' | 'insufficient' | 'blocked' | 'lost', kind: PricingKind = 'tokens') {
    const mockApi = new URL('./usage-sample-fetch.ts', import.meta.url).href;
    const sample = fileURLToPath(new URL('./examples/test-usage.mjs', import.meta.url));
    const child = spawn(process.execPath, ['--import', mockApi, sample, 'client', 'model', kind],
        { env: { outcome }, signal: t.signal, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    const reports: { usageId: string; quantities: object }[] = [];
    child.on('message', message => reports.push(message as typeof reports[number]));
    assert.ok(child.stdin && child.stdout && child.stderr);
    const exited = once(child, 'close');
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    const lines = createInterface({ input: child.stdout });
    child.stdin.end('key\n');
    try {
        const first = await lines[Symbol.asyncIterator]().next();
        assert.ok(!first.done, errors);
        const authorize = new URL(first.value);
        assert.equal(authorize.origin + authorize.pathname, 'https://dashboard.dotloft.dev/oauth/authorize');
        const callback = new URL(authorize.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', authorize.searchParams.get('state')!);
        callback.searchParams.set('code', 'test-code');
        if (outcome === 'success') {
            const status = await new Promise<number | undefined>((resolve, reject) => {
                get({ hostname: callback.hostname, port: callback.port, path: '//[', signal: t.signal }, response => {
                    response.resume();
                    resolve(response.statusCode);
                }).on('error', reject);
            });
            assert.equal(status, 400);
        }
        const response = await fetch(callback, { signal: t.signal, headers: { Connection: 'close' } });
        const body = await response.text();
        const completed = outcome === 'success' || outcome === 'insufficient';
        assert.equal(response.status, completed ? 200 : 502, errors);
        assert.deepEqual(await exited, [completed ? 0 : 1, null], errors);
        return { output, errors, body, reports };
    } finally {
        lines.close();
        if (child.exitCode === null) child.kill();
    }
}

test('同梱サンプルは認可コードを交換し、報告した利用の引落額と残高を表示する', { timeout: 30_000 }, async t => {
    const { output, reports } = await runUsageSample(t, 'success');
    assert.equal(reports.length, 1);
    assert.match(output, /\bcharged: '2\.45'/);
    assert.match(output, /\bafter: '-0\.45'/);
});

test('同梱サンプルは残高不足なら報告せず、端末とブラウザーに購入ページの URL を出して正常に終わる', { timeout: 30_000 }, async t => {
    const { output, body, reports } = await runUsageSample(t, 'insufficient');
    assert.deepEqual(reports, []);
    for (const shown of [output, body]) assert.ok(shown.includes('https://dashboard.dotloft.dev/buy/service'));
});

test('同梱サンプルは残高不足以外の理由で利用できないとき、報告も購入の案内もせずに失敗終了する', { timeout: 30_000 }, async t => {
    const { output, errors, body, reports } = await runUsageSample(t, 'blocked');
    assert.deepEqual(reports, []);
    assert.match(errors, /customer_blocked/u);
    for (const shown of [output, errors, body]) assert.ok(!shown.includes('/buy/'));
});

test('同梱サンプルは利用報告の応答を失っても照合用の利用 ID を表示する', { timeout: 30_000 }, async t => {
    const { output, reports } = await runUsageSample(t, 'lost');
    assert.equal(new Set(reports.map(({ usageId }) => usageId)).size, 1);
    assert.ok(output.includes(reports[0]!.usageId));
});

test('同梱サンプルは商品の種類に合う数量を報告する', { timeout: 30_000 }, async t => {
    for (const [kind, quantities] of [
        ['tokens', { inputTokens: 1250, outputTokens: 300 }], ['total_tokens', { totalTokens: 1550 }], ['quantity', { quantity: 1 }],
    ] as const) {
        const { reports } = await runUsageSample(t, 'success', kind);
        assert.deepEqual(reports.map(report => report.quantities), [quantities]);
    }
});
