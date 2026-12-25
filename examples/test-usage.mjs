import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DotloftClient } from '@dotloft/sdk';

const quantities = {
    tokens: { inputTokens: 1250, outputTokens: 300 },
    total_tokens: { totalTokens: 1550 },
    quantity: { quantity: 1 },
};
const [clientId, productId, kind = 'tokens', ...extra] = process.argv.slice(2);
if (!clientId || !productId || productId.startsWith('-') || !Object.hasOwn(quantities, kind) || extra.length > 0)
    throw new Error('CLIENT_ID PRODUCT_ID [tokens|total_tokens|quantity] を指定してください。');
const apiKey = readFileSync(0, 'utf8').trim();

const client = new DotloftClient({ apiKey });
const callback = new URL('http://127.0.0.1:9326/callback');
const { url, state, codeVerifier } = await client.startConnection({ clientId, redirectUri: callback.href });

async function reportOnce(code) {
    const { linkId } = await client.exchangeCode({ code, redirectUri: callback.href, codeVerifier });
    const before = await client.balance({ linkId, productId });
    if (before.reason === 'insufficient_balance') {
        const guidance = `残高が足りません。次のページでクレジットを購入してから、同じコマンドをもう一度実行してください。\n${before.purchaseUrl}`;
        console.log(guidance);
        return guidance;
    }
    if (!before.allowed) throw new Error(`利用できません（${before.reason}）。`);
    const usage = { linkId, usageId: randomUUID(), productId, ...quantities[kind] };
    console.log({ usageId: usage.usageId });
    const report = await client.reportUsage(usage);
    console.log('利用を報告しました。', { before: before.balance, charged: report.amount });
    const after = await client.balance({ linkId, productId });
    console.log({ after: after.balance });
    return '利用を報告しました。ターミナルで結果を確認してください。';
}

const server = createServer(async (request, response) => {
    const received = URL.parse(request.url, callback);
    if (request.method !== 'GET' || received?.pathname !== callback.pathname || received.searchParams.get('state') !== state) {
        response.writeHead(400).end();
        return;
    }
    server.close();
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    try {
        const code = received.searchParams.get('code');
        if (!code) throw new Error('Dotloft の認可を完了できませんでした。');
        response.end(await reportOnce(code));
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
        response.writeHead(502).end('操作を完了できませんでした。ターミナルで詳細を確認してください。');
    }
});
server.listen(Number(callback.port), callback.hostname, () => console.log(url));
