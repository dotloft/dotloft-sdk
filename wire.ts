/** 通貨の単位で表した金額の十進文字列。 */
export type DecimalAmount = `${number}`;

export type Currency = 'jpy';

/** tokens は区分ごとのトークン数、total_tokens は合計のトークン数、quantity は単位の数に単価を掛けます。 */
export type PricingKind = 'tokens' | 'total_tokens' | 'quantity';

/** 100万トークンあたりの、区分ごとの単価。 */
export type TokenRates = {
    inputRate: DecimalAmount;
    cacheHitRate: DecimalAmount;
    cacheWriteShortRate: DecimalAmount;
    cacheWriteLongRate: DecimalAmount;
    outputRate: DecimalAmount;
};

export type ProductRates = TokenRates & {
    /** 合計100万トークンあたりの単価。 */
    tokenRate: DecimalAmount;
    /** 1回あたりの単価。 */
    unitRate: DecimalAmount;
};

export type TokenQuantities = {
    /** キャッシュヒットとキャッシュ書き込みのトークン数は含めません。 */
    inputTokens: number;
    cacheHitTokens: number;
    /** 保存時間が1時間未満のキャッシュ書き込み。 */
    cacheWriteShortTokens: number;
    /** 保存時間が1時間以上のキャッシュ書き込み。 */
    cacheWriteLongTokens: number;
    /** 思考（推論）のトークン数も含めます。 */
    outputTokens: number;
};

export type ServiceUsageDenial =
    | 'seller_suspended'
    | 'customer_blocked';

export type BalanceDenialReason = ServiceUsageDenial
    | 'customer_not_connected'
    | 'product_deleted'
    | 'insufficient_balance';

export type UsageAvailability = {
    /** 顧客が販売者ごとに持つ残高。サービスを利用できるかは allowed で判断します。 */
    balance: DecimalAmount;
    currency: Currency;
    /** このサービスの購入ページ。残高が足りないときに、利用者をここへ案内します。 */
    purchaseUrl: string;
} & (
    | { allowed: true; reason: null }
    | { allowed: false; reason: BalanceDenialReason }
);

export type UsageReport = {
    /** 連携したときに受け取った連携 ID。 */
    linkId: string;
    usageId: string;
    productId: string;
} & (Partial<TokenQuantities> | { totalTokens: number } | { quantity: number });

export type UsageBreakdown =
    | ({ pricingKind: 'tokens' } & TokenQuantities & TokenRates)
    | { pricingKind: 'total_tokens'; totalTokens: number; tokenRate: DecimalAmount }
    | { pricingKind: 'quantity'; quantity: number; unitRate: DecimalAmount };

export type RecordedUsage = {
    usageId: string;
    productId: string;
    state: 'recorded' | 'cancelled';
    amount: DecimalAmount;
    currency: Currency;
    reportedAt: number;
    /** 販売者本人のテストの利用なら false。 */
    livemode: boolean;
} & UsageBreakdown;

export interface CancelledUsage {
    usageId: string;
    state: 'cancelled';
}
