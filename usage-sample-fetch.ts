import assert from 'node:assert/strict';

const { outcome } = process.env;
let reported = false;
globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    assert.equal(new URL(request.url).origin, 'https://platform.dotloft.dev');
    switch (new URL(request.url).pathname) {
        case '/v1/connect':
            assert.equal((await request.json() as { code: string }).code, 'test-code');
            return Response.json({ linkId: 'dl_link_test' });
        case '/v1/balance':
            assert.deepEqual(await request.json(), { linkId: 'dl_link_test', productId: 'model' });
            return Response.json({ currency: 'jpy', purchaseUrl: 'https://dashboard.dotloft.dev/buy/service',
                ...(outcome === 'blocked' ? { balance: '2', allowed: false, reason: 'customer_blocked' }
                    : outcome === 'insufficient' || reported
                        ? { balance: reported ? '-0.45' : '0', allowed: false, reason: 'insufficient_balance' }
                        : { balance: '2', allowed: true, reason: null }) });
        case '/v1/usage': {
            const { usageId, linkId, productId, ...quantities } = await request.json() as Record<string, unknown>;
            assert.deepEqual({ linkId, productId }, { linkId: 'dl_link_test', productId: 'model' });
            reported = true;
            process.send?.({ usageId, quantities });
            if (outcome === 'lost') throw new TypeError('response lost');
            return Response.json({ usageId, amount: '2.45', currency: 'jpy' });
        }
        default:
            assert.fail(request.url);
    }
};
