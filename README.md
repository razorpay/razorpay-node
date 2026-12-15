# Razorpay Node SDK

[![npm](https://img.shields.io/npm/v/razorpay.svg?maxAge=2592000?style=flat-square)](https://www.npmjs.com/package/razorpay)

Official nodejs library for [Razorpay API](https://docs.razorpay.com/docs/payments).

Read up here for getting started and understanding the payment flow with Razorpay: <https://docs.razorpay.com/docs/getting-started>

## Installation

```bash
npm i razorpay
```

## Documentation

Documentation of Razorpay's API and their usage is available at <https://docs.razorpay.com>

### Basic Usage

Instantiate the razorpay instance with `key_id` & `key_secret`. You can obtain the keys from the dashboard app ([https://dashboard.razorpay.com/#/app/keys](https://dashboard.razorpay.com/#/app/keys))

```js
const Razorpay = require('razorpay');

var instance = new Razorpay({
  key_id: 'YOUR_KEY_ID',
  key_secret: 'YOUR_KEY_SECRET',
});
```

### Using Access Token
Instantiate the razorpay instance with `access_token`. The `access_token` can be obtained only in case if you are a platform partner. For more information, refer page - https://razorpay.com/docs/partners/platform/.

```js
const Razorpay = require('razorpay');

var instance = new Razorpay({
  "oauthToken": "ACCESS_TOKEN"
})
```
x
The resources can be accessed via the instance. All the methods invocations follows the namespaced signature

```js
// API signature
// {razorpayInstance}.{resourceName}.{methodName}(resourceId [, params])

// example
instance.payments.fetch(paymentId);
```

Every resource method returns a promise.

```js
instance.payments
  .all({
    from: '2016-08-01',
    to: '2016-08-20',
  })
  .then(response => {
    // handle success
  })
  .catch(error => {
    // handle error
  });
```

If you want to use callbacks instead of promises, every resource method will accept a callback function as a last parameter. The callback functions will behave as [Error First Callbacks ](http://fredkschott.com/post/2014/03/understanding-error-first-callbacks-in-node-js/)

```js
instance.payments.all(
  {
    from: '2016-08-01',
    to: '2016-08-20',
  },
  (error, response) => {
    if (error) {
      // handle error
    } else {
      // handle success
    }
  }
);
```

## Keyless API access (workload identity + DPoP, preview)

No key secret: the SDK gets a short-lived AWS identity token, exchanges it at
`POST https://auth.razorpay.com/v3/token` for a 5-15 minute DPoP-bound credential,
renews it at about two-thirds of its lifetime, and signs each request with an
in-memory sender key (RS256 by default; never written to disk). Needs Node.js 16+.

```bash
npm install razorpay @aws-sdk/client-sts   # client-sts is an optional peer dependency, needed only for source 'aws'
```

```js
const instance = new Razorpay({
  auth: {
    type: 'workload',
    clientId: '<client id>',
    mode: 'test',
    scopes: ['orders_create', 'orders_read'],
    source: 'aws'
  }
})
```

With `source: 'aws'` the SDK calls STS `GetWebIdentityToken` (audience `https://auth.razorpay.com`, RS256,
60 s, tag `rzp_jkt=<sender key thumbprint>`) on the regional STS endpoint, using the AWS SDK's default
credential chain. Region: `awsRegion`, else `AWS_REGION` / `AWS_DEFAULT_REGION`, else the AWS shared config.
The IAM role needs `sts:GetWebIdentityToken` and `sts:TagGetWebIdentityToken`, with outbound identity
federation enabled for the account. If `@aws-sdk/client-sts` is not installed, the constructor throws a
`TokenSourceError` saying so; key/secret users do not need it.

Overrides: `awsStsClient` (your own `STSClient`, e.g. custom credentials), or `awsGetWebIdentityToken`
(do the call yourself):

```js
awsGetWebIdentityToken: async ({ audience, signingAlgorithm, durationSeconds, tags }) =>
  (await sts.send(new GetWebIdentityTokenCommand({
    Audience: [audience], SigningAlgorithm: signingAlgorithm, DurationSeconds: durationSeconds, Tags: tags
  }))).WebIdentityToken
```

Other options: `accountId` (connected apps), `algorithm: 'ES256'`,
`contentHashes: true` (adds `rzp_bh` / `rzp_qh` body and query hashes to each proof). `source` may also be
a function returning the assertion; `'gcp'` and `'kubernetes'` are stubs.

`accountId` is sent as `account_id`, which the exchange does not accept yet (`invalid_request`); leave it
unset for now. `exchangeUrl` must normalise to the exchange's configured `htu` (`KEYLESS_TOKEN_HTU`, default
`https://auth.razorpay.com/v3/token`). For API requests the proof's `htu` is always `https://` + host (as
sent in `Host`, default port dropped) + path, which is what Edge checks, also for a custom `apiUrl`.

### IAM policy (source `aws`)

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["sts:GetWebIdentityToken", "sts:TagGetWebIdentityToken"],
    "Resource": "*",
    "Condition": {
      "ForAllValues:StringEquals": {
        "sts:IdentityTokenAudience": "https://auth.razorpay.com",
        "aws:TagKeys": ["rzp_jkt"]
      },
      "Null": { "sts:IdentityTokenAudience": "false" },
      "NumericLessThanEquals": { "sts:DurationSeconds": 60 }
    }
  }]
}
```

Outbound identity federation is off by default; enable it for the account first. The SDK asks for a 60 s
RS256 token with audience `https://auth.razorpay.com` and the single tag `rzp_jkt` (the sender key thumbprint).

### EKS (IRSA)

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: payments-api
  annotations:
    eks.amazonaws.com/role-arn: arn:aws:iam::<account-id>:role/razorpay-keyless   # role with the policy above
---
# Deployment pod spec
spec:
  serviceAccountName: payments-api
  containers:
    - name: app
      env:
        - { name: AWS_REGION, value: ap-south-1 }   # GetWebIdentityToken is regional-only
```

The AWS SDK picks up the IRSA web identity credentials on its own; no Razorpay secret is mounted.

### Errors and retries

Keyless failures reject with `Razorpay.KeylessError` (`instanceof` works). It has `status` (also
`statusCode`), `source` (`'token_source'`, `'exchange'` or `'edge'`), `code`, `reason`, `retryable`, and
`error` (Razorpay's `{ code, description, source, step, reason, metadata }`). Other API errors keep the usual
`{ statusCode, error }` shape.

```js
try {
  await instance.orders.create({ amount: 50000, currency: 'INR' })
} catch (err) {
  if (err instanceof Razorpay.KeylessError && err.reason === 'identity_suspended') { /* alert, stop */ }
  else if (err instanceof Razorpay.KeylessError && err.retryable) { /* retry later */ }
  else throw err
}
```

What the SDK does itself: the credential is renewed in the background at about two-thirds of its lifetime
(minus up to 5% jitter), one exchange at a time; on a failed renewal the current credential is used until it
expires. Exchange `temporarily_unavailable` (503), 5xx and STS throttling are retried with backoff (a fresh AWS
token on every attempt; a token that already got a credential is never sent again). A 401 `dpop_clock_skew`
is retried once after taking the offset from the `Date` header (offsets above 5 minutes are ignored: fix the
host clock). Nothing else is retried; API calls, writes in particular, are never retried by the SDK.

| `source` / `reason` | Status | Meaning | What to do |
| --- | --- | --- | --- |
| edge `identity_suspended` | 401 | The workload identity is not active (suspended, revoked, wrong client) | Not retryable. Check the identity in the Dashboard |
| edge `ip_not_allowed` | 401 | Caller IP is outside the identity's IP allow-list | Not retryable. Fix the egress IP or the allow-list |
| edge `scope_not_allowed` | 403 | The API is not open to DPoP tokens | Not retryable. Use only supported APIs |
| edge `dpop_required` | 401 | The route needs a DPoP token | Check nothing strips the `DPoP` / `Authorization` headers |
| edge `dpop_clock_skew` | 401 | Proof time outside 60 s, still after one retry | Sync the host clock (NTP) |
| edge `dpop_htm_htu_mismatch` | 401 | Proof URL differs from what Edge saw | Proxy rewriting host or path; check `apiUrl` |
| edge `dpop_replay`, `dpop_binding_mismatch`, `dpop_malformed`, `dpop_invalid_signature`, `dpop_content_mismatch` | 401 | Proof refused | Not retryable as is; report with the request id |
| edge, `code: SERVER_ERROR`, `reason: null` | 503 | Edge's replay or client store is down | Retryable. See below for writes |
| exchange `invalid_client` | 401 | Identity token refused (audience, role, tag, allow-list, IP) | Check IAM policy, client id, `mode` |
| exchange `invalid_dpop_proof` | 400 | Exchange proof refused (often clock) | Sync the clock |
| exchange `invalid_scope` / `invalid_request` | 400 | Scopes not granted / malformed request | Fix `scopes` / options |
| exchange `temporarily_unavailable` | 503 | Exchange dependency down | Retryable; already retried with backoff |
| token_source `token_source_throttled` | 503 | STS throttling outlasted the retries | Retryable |
| token_source `token_source_error`, `assertion_reused` | 500 | STS / token source failed | Check IAM, region, `@aws-sdk/client-sts` |

**Writes and 503.** Edge records every write's proof to block replays. If that store is unavailable, a write
(`POST`, `PUT`, `PATCH`, `DELETE`) without an `Idempotency-Key` header is refused with 503 `SERVER_ERROR`
("Retry with an Idempotency-Key header") while reads continue. The SDK does not invent idempotency keys and
does not retry writes; the Razorpay APIs in this SDK do not take an `Idempotency-Key` header today, so treat
such a 503 as "not executed" and retry the write from your own code once the service recovers.

## Supported Resources
- [Account](documents/account.md)

- [Addon](documents/addon.md)

- [Item](documents/items.md)

- [Customer](documents/customer.md)

- [Token](documents/token.md)

- [Order](documents/order.md)

- [Payments](documents/payment.md)

- [Settlements](documents/settlement.md)

- [Fund](documents/fund.md)

- [Refunds](documents/refund.md)

- [Invoice](documents/invoice.md)

- [Subscriptions](documents/subscription.md)

- [Payment Links](documents/paymentLink.md)

- [Product Configuration](documents/productConfiguration)

- [Smart Collect](documents/virtualAccount.md)

- [Stakeholder](documents/stakeholders.md)

- [Route](documents/transfer.md)

- [QR Code](documents/qrcode.md)

- [Emandate](documents/emandate.md)

- [Cards](documents/card.md)

- [Paper NACH](documents/papernach.md)

- [UPI](documents/upi.md)

- [Register Emandate and Charge First Payment Together](documents/registerEmandate.md)

- [Register NACH and Charge First Payment Together](documents/registerNach.md)

- [Payment Verification](documents/paymentVerfication.md)

- [Webhook](documents/webhook.md)

- [Dispute](documents/disputes.md)

- [Document](documents/documents.md)

- [oAuthTokenClient](documents/oAuthTokenClient.md)

---

## Development

```bash
npm install
```

## Testing

```bash
npm test
```

## Release

1.  Switch to `master` branch. Make sure you have the latest changes in the local master
2.  Update the `CHANGELOG.md` & bump the version in `package.json`
3.  Commit
4.  Tag the release & push to Github
5.  Create a release on GitHub using the website with more details about the release
6.  Publish to npm with `npm publish` command

## Licence

MIT Licensed. See [LICENSE.txt](LICENSE.txt) for more details
