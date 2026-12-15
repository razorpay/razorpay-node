import API, { RazorpayHeaders } from './types/api'
import addons from "./types/addons"
import plans from "./types/plans"
import items from "./types/items"
import fundAccount from "./types/fundAccount"
import invoices from "./types/invoices"
import transfers from "./types/transfers"
import settlements from './types/settlements'
import orders from './types/orders'
import refunds from './types/refunds'
import qrCode from './types/qrCode'
import virtualAccounts from './types/virtualAccounts'
import payments from './types/payments'
import subscriptions from './types/subscriptions'
import paymentLink from './types/paymentLink'
import cards from './types/cards'
import { validateWebhookSignature } from "./utils/razorpay-utils"
import customers from './types/customers'
import accounts from './types/accounts'
import stakeholders from './types/stakeholders'
import webhooks from './types/webhooks'
import products from './types/products'
import tokens from './types/tokens'
import iins from './types/iins'
import documents from './types/documents'
import disputes from './types/disputes'

/**
 * Keyless API access: workload identity + DPoP. The SDK gets a platform
 * assertion, exchanges it at POST https://auth.razorpay.com/v3/token for a
 * DPoP-bound temporary credential, caches and renews it, and signs each request.
 */
interface IWorkloadAuthConfig {
    type: 'workload';
    clientId: string;
    mode: 'test' | 'live';
    scopes?: string[];
    /** Connected apps only: the merchant to act for. Not accepted by the exchange yet (invalid_request). */
    accountId?: string;
    /** 'aws' (POC), 'gcp' / 'kubernetes' (stubs), or a function returning the assertion. */
    source: 'aws' | 'gcp' | 'kubernetes' | ((ctx: { audience: string; jkt: string }) => Promise<string> | string);
    /**
     * Source 'aws' calls STS GetWebIdentityToken itself through the optional peer dependency
     * @aws-sdk/client-sts (install it). Region: awsRegion, AWS_REGION, AWS_DEFAULT_REGION, else the AWS SDK default.
     */
    awsRegion?: string;
    /** Optional pre-built @aws-sdk/client-sts STSClient (custom credentials or config); must have send(). */
    awsStsClient?: { send(command: unknown): Promise<{ WebIdentityToken?: string }> };
    /**
     * Optional override for source 'aws': do the GetWebIdentityToken call yourself, e.g.
     * GetWebIdentityTokenCommand({ Audience: [audience], SigningAlgorithm: signingAlgorithm,
     * DurationSeconds: durationSeconds, Tags: tags }), and return WebIdentityToken.
     */
    awsGetWebIdentityToken?: (req: {
        audience: string; signingAlgorithm: string; durationSeconds: number;
        tags: { Key: string; Value: string }[];
    }) => Promise<string | { WebIdentityToken?: string }>;
    tokenPath?: string;
    /** Sender key algorithm. RS256 is the only one Razorpay accepts. */
    algorithm?: 'RS256';
    /** Add rzp_bh / rzp_qh to every proof. Default false. */
    contentHashes?: boolean;
    /** Default https://auth.razorpay.com/v3/token. Must normalise to the exchange's KEYLESS_TOKEN_HTU. */
    exchangeUrl?: string;
    /** Default https://api.razorpay.com. Proof htu is always https + host + path, as Edge builds it. */
    apiUrl?: string;
    /** Largest clock offset taken from a Date header, ms. Default 300000 (5 min). */
    maxClockOffsetMs?: number;
    /** Exchange attempts per renewal (fresh assertion each). Default 3. */
    maxAttempts?: number;
    /** First backoff after STS throttling, ms. Default 1000. */
    throttleBackoffMs?: number;
    /** Token exchange timeout, ms. Default 10000. */
    timeout?: number;
}

type KeylessErrorReason =
    | 'dpop_malformed' | 'dpop_invalid_signature' | 'dpop_htm_htu_mismatch' | 'dpop_clock_skew'
    | 'dpop_binding_mismatch' | 'dpop_content_mismatch' | 'dpop_replay'
    | 'identity_suspended' | 'ip_not_allowed' | 'dpop_required' | 'scope_not_allowed'
    | 'invalid_request' | 'unsupported_grant_type' | 'invalid_client' | 'invalid_dpop_proof'
    | 'invalid_scope' | 'temporarily_unavailable' | 'network_error' | 'bad_credential'
    | 'token_source_throttled' | 'token_source_error' | 'assertion_reused';

/**
 * A keyless auth failure: token source (STS), token exchange (/v3/token) or Edge refusal
 * (401 dpop_* / identity_suspended / ip_not_allowed / dpop_required, 403 scope_not_allowed, 503).
 * Never contains the assertion, the access token, a proof or key material.
 */
declare class KeylessError extends Error {
    name: 'KeylessError';
    /** HTTP status (token source: 503 if retryable, else 500). */
    status: number;
    statusCode: number;
    source: 'token_source' | 'exchange' | 'edge';
    /** Exchange: OAuth error; Edge: error.code (BAD_REQUEST_ERROR, SERVER_ERROR); token source: KEYLESS_TOKEN_SOURCE. */
    code: string;
    /** Edge error.reason, the exchange OAuth error, or a token source reason. null for Edge 503. */
    reason: KeylessErrorReason | (string & {}) | null;
    retryable: boolean;
    /** Razorpay error object, as Edge sent it for source 'edge'. */
    error: {
        code: string;
        description: string;
        source?: string;
        step?: string;
        reason?: string | null;
        metadata?: Record<string, unknown>;
    };
    /** Edge only: the WWW-Authenticate header (DPoP algs="RS256"). */
    wwwAuthenticate?: string;
}

interface IRazorpayConfig {
    key_id?: string;
    key_secret?: string;
    headers?: RazorpayHeaders;
    oauthToken?: string;
    auth?: IWorkloadAuthConfig;
}

declare class Razorpay {
    static VERSION: string
    static validateWebhookSignature: typeof validateWebhookSignature
    /** Keyless auth failures: `err instanceof Razorpay.KeylessError`. */
    static readonly KeylessError: typeof KeylessError

    constructor(config: IRazorpayConfig)
    api: API
    /**
     * Accounts Entity
     * @see https://razorpay.com/docs/api/partners/account-onboarding/
     */
    accounts: ReturnType<typeof accounts>
    /**
     * Customers Entity
     * @see https://razorpay.com/docs/api/customers/
     */
    customers: ReturnType<typeof customers>
    /**
     * Addons Entity
     * @see https://razorpay.com/docs/api/payments/subscriptions/#add-on
     */
    addons: ReturnType<typeof addons>
    /**
     * Plans Entity
     * @see https://razorpay.com/docs/api/payments/subscriptions/#plans
     */
    plans: ReturnType<typeof plans>
    /**
     * Orders Entity
     * @see https://razorpay.com/docs/api/orders
     */
    orders: ReturnType<typeof orders>
    /**
     * Payments Entity
     * @see https://razorpay.com/docs/api/payments
     */
    payments: ReturnType<typeof payments>
    /**
     * Transfers Entity
     * @see https://razorpay.com/docs/api/payments/route/transfers
     */
    transfers: ReturnType<typeof transfers>
    /**
     * Refunds Entity
     * @see https://razorpay.com/docs/api/refunds
     */ 
    refunds: ReturnType<typeof refunds>
    /**
     * Cards Entity
     */
    cards: ReturnType<typeof cards>
    /**
     * FundaAccount Entity
     * @see https://razorpay.com/docs/api/x/fund-accounts/
     */
    fundAccount: ReturnType<typeof fundAccount>
    /**
     * Items Entity
     * @see https://razorpay.com/docs/payments/invoices/items/api/
     */
    items: ReturnType<typeof items>
    /**
     * PaymentLinks Entity
     * @see https://razorpay.com/docs/payments/payment-links/apis
     */
    paymentLink: ReturnType<typeof paymentLink>
    /**
     * Products Entity
     * @see https://razorpay.com/docs/payments/payment-links/apis
     */
    products: ReturnType<typeof products>
    /**
     * Invoices Entity
     * @see https://razorpay.com/docs/payments/invoices/apis/
     */
    invoices: ReturnType<typeof invoices>
    /**
     * QrCode Entity
     * @see https://razorpay.com/docs/payments/qr-codes/apis/
     */
    qrCode: ReturnType<typeof qrCode>
    /**
     * Subscrptions Entity
     * @see https://razorpay.com/docs/api/payments/subscriptions/#subscriptions
     */
    subscriptions: ReturnType<typeof subscriptions>
    /**
     * Stakeholders Entity
     * @see https://razorpay.com/docs/api/partners/stakeholder#stakeholders-entity
     */
    stakeholders: ReturnType<typeof stakeholders>
    /**
     * Settlements Entity
     * @see https://razorpay.com/docs/api/settlements
     */
    settlements: ReturnType<typeof settlements>
    /**
     * VirtualAccounts Entity
     * @see https://razorpay.com/docs/api/payments/smart-collect/
     */
    virtualAccounts: ReturnType<typeof virtualAccounts>
    /**
     * Webhook Entity
     * @see https://razorpay.com/docs/api/partners/webhooks/#webhook-entity
     */
    webhooks: ReturnType<typeof webhooks>
    /**
     * Tokens Entity
     * @see https://razorpay.com/docs/payments/payment-methods/cards/token-hq/merchant-requestor-with-network-tokens/apis/#1-tokenise-cards
     */
    tokens: ReturnType<typeof tokens>
    /**
     * Iins Entity
     * @see https://razorpay.com/docs/api/payments/cards/iin-api/#iin-entity
     */
    iins: ReturnType<typeof iins>
    /**
     * Documents Entity
     * @see https://razorpay.com/docs/api/documents
     */
    documents: ReturnType<typeof documents>
    /**                     
     * Dispute Entity
     * @see https://razorpay.com/docs/api/disputes
     */
    disputes: ReturnType<typeof disputes>
}

export = Razorpay
