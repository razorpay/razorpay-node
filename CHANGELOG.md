# Changelog

## Unreleased (pre-release, not for npm `latest`)
feat: Keyless API access (preview): `auth: { type: 'workload', ... }` with OIDC workload identity (AWS STS `GetWebIdentityToken`) and DPoP-bound temporary credentials. Node.js 16+; `@aws-sdk/client-sts` is an optional peer dependency. key_id/key_secret and oauthToken behaviour is unchanged.
- `Razorpay.KeylessError` (`status`, `source`, `code`, `reason`, `retryable`, `error`) for token source, exchange and Edge refusals (`identity_suspended`, `ip_not_allowed`, `scope_not_allowed`, `dpop_*`, 503).
- Background renewal at ~2/3 of the lifetime with jitter, single flight, current credential kept until expiry on failure; exchange 503 / STS throttling retried with backoff and a fresh AWS token per attempt.
- One retry on 401 `dpop_clock_skew` (exact `error.reason`), clock offset from `Date` bounded to 5 minutes.
- API proof `htu` built as Edge does (`https` + Host + raw path), also for custom `apiUrl` ports.

## 2.9.8 - 2026-07-15
chore: Bump `axios` from `^1.6.8` to `^1.18.1` to pick up upstream security fixes
chore: Migrate build toolchain from Babel 6 to Babel 7 (`@babel/cli`, `@babel/core`, `@babel/preset-env`, `@babel/register`); resolves critical `babel-traverse@6.26.0` advisory GHSA-67hx-6x53-jw92. Dev-only change, no runtime impact.

## 2.9.7 - 2026-06-10
fix: Use random nonce per call in AES-GCM onboarding signature

## 2.9.6 - 2025-02-24
feat: Added support for access token based authentication mechanism
- Added oauth APIs (getAuthURL, getAccessToken, refreshToken, revokeToken)
- Added support for onboarding signature generation
- Doc updated

## 2.9.5 - 2024-10-23
fix: Cancel subscription `cancelAtCycleEnd` now supports both `boolean` and `0/1` values as expected.
## 2.9.4 - 2024-05-17
fix: Resolve SSRF vulnerability in request handling
feat: Added new API endpoints
- Added support for `addBankAccount`, `deleteBankAccount`, `requestEligibilityCheck` & `fetchEligibility` on customer
- Added support for [Dispute](https://razorpay.com/docs/api/disputes/)
- Added support for [Document](https://razorpay.com/docs/api/documents/)
- Added support for `viewRtoReview` & `editFulfillment` on order
- Added support for fetch all IINs Supporting native otps & fetch all IINs with business sub-type using `all`

## 2.9.3 - 2024-04-18
fix: Type definition for Product and Customer has been updated.

## 2.9.2 - 2023-08-16
chore: Changed Content-Type of all APIs from application/x-www-form-urlencoded to application/json

## 2.9.1 - 2023-07-18

fix: A bug in the “Create Payment Link” request has been fixed.

## 2.9.0 - 2023-06-30

feat: Added new API endpoints
- Added account onboarding API `create`, `fetch`, `edit`, `delete`
- Added stakeholders API `create`, `fetch`, `fetchAll`, `edit`
- Added product configuration API  `requestProductConfiguration`, `fetch`, `edit`,  `fetchTnc
- Added webhooks API `create`, `fetch`, `fetchAll`, `edit`, `delete`
- Added Documents API `uploadAccountDoc`, `fetchAccountDoc`, `uploadStakeholderDoc` , `fetchStakeholderDoc`
- Added token sharing API `create`, `fetch`, `delete`, `processPaymentOnAlternatePAorPG`

## 2.8.6 - 2023-02-22

feat(Typescript): add typescript definitions

- TypeScript definitions for all modules and functions in the SDK.
- Add comments throughout the codebase to improve readability and maintainability.
- Add a type declarations file (*.d.ts) to provide better type checking and editor support for consumers of the SDK.

Overall, this update should provide a better developer experience for anyone using the SDK, by leveraging the power of TypeScript's static type checking and providing clearer documentation and comments throughout the codebase.

Note: This release is a patch of the previous release that includes an update to the `razorpay.d.ts` file

## 2.8.5 - 2023-02-22

feat(Typescript): add typescript definitions

- TypeScript definitions for all modules and functions in the SDK.
- Add comments throughout the codebase to improve readability and maintainability.
- Add a type declarations file (*.d.ts) to provide better type checking and editor support for consumers of the SDK.

Overall, this update should provide a better developer experience for anyone using the SDK, by leveraging the power of TypeScript's static type checking and providing clearer documentation and comments throughout the codebase.

## 2.8.4 - 2022-11-21

- [#310](https://github.com/razorpay/razorpay-node/pull/310) [`3e6daf3`](https://github.com/razorpay/razorpay-node/commit/3e6daf3c555f62eb23660a54eaae756e395ea3b6) : Thanks [@ankitdas13](https://github.com/ankitdas13)! - Fixed `virtualAccount.close` function implementation

- [#311](https://github.com/razorpay/razorpay-node/pull/322) [`653a278`](https://github.com/razorpay/razorpay-node/commit/653a2784b57095170ee3c0b3dff877aa7d8afca4):  Thanks [@ankitdas13](https://github.com/ankitdas13)! - Fixed `orders.create` function by passing `partial_payment` boolean

## 2.8.3 - 2022-07-28
- [Bugfix]: create order api
- Updated Documentation

## 2.8.2 - 2022-06-29
- Added Third party validation & Otp API for Payment (createUpi, validateVpa,
otpGenerate, otpSubmit, otpResend)
- Update Documention

## 2.8.1 - 2022-03-09

- fix: passing `fixed_amount` boolean issue when creating qrcode
- fix: passing `partial_payment` boolean issue when creating qrcode
- fix: passing `settle_full_balance` boolean issue when creating settlments
- fix: item create api 
- Added Card api
- Updated Documention.

## 2.8.0 - 2021-11-21
- Items end point API [[#235](https://github.com/razorpay/razorpay-node/pull/235)]
- QR code end point API [[#228](https://github.com/razorpay/razorpay-node/pull/228)]
- Update, create registration link,fetch details of a Pending Update, deleteOffer, cancel, pause and resume subscription API [[#214](https://github.com/razorpay/razorpay-node/pull/214)]
- addReceiver, allowedPayer and deleteAllowedPayer (Virtual Account) TPV API'S [[#231](https://github.com/razorpay/razorpay-node/pull/231)]
- paymentVerification ,fetchPaymentDowntimeById, fetchPaymentDowntime,fetchCardDetails, transfer,fetchTransfer, fetchRefund,fetchMultipleRefund,createPaymentJson ,createRecurringPayment & edit function (Payment) [[#232](https://github.com/razorpay/razorpay-node/pull/232)]
- Fetch all Addons [[#219](https://github.com/razorpay/razorpay-node/pull/219)]
- Fetch all Customers [[#221](https://github.com/razorpay/razorpay-node/pull/221)]
- Fund account end point API [[#222](https://github.com/razorpay/razorpay-node/pull/222)]
- Edit orders [[#223](https://github.com/razorpay/razorpay-node/pull/223)]
- Added edit, notifyBy (PaymentLink) [[#225](https://github.com/razorpay/razorpay-node/pull/225)]  
- qrCode end point API [[#228](https://github.com/razorpay/razorpay-node/pull/228)]
- Edit refund [[#229](https://github.com/razorpay/razorpay-node/pull/229)]
- Settlements end point API [[#230](https://github.com/razorpay/razorpay-node/pull/230)]

- Added Signature verficiation [[#232](https://github.com/razorpay/razorpay-node/pull/232)]
- Update readme file [[#233](https://github.com/razorpay/razorpay-node/pull/233)]



## 2.0.7 - 2021-08-20
- Added new payment link end point in Api (#203).
- Updated dependencies.

## 2.0.6 - 2020-01-28
- fix: receipt is an optional param when creating orders (#118).
- Updated dependencies.

## 2.0.5 - 2019-08-12
- Added support for Order creation amount=0 + method=emandate.
- Dependency updates.

## 2.0.4 - 2019-03-06
- Added `recipient_settlement_id` parameter for Transfers.
- Renamed "X-Razorpay-Header" to "X-Razorpay-Signature header" in the error message in `validateWebhookSignature`.
- Added support for `currency` in `capture` method for Payments.

## 2.0.3 - 2018-11-13
- Added support for Partner Auth.

## 2.0.2 - 2018-11-08
- Added support for TypeScript.

## 2.0.1 - 2018-6-26
### Fixed
- Security Fixes

## 2.0.0 - 2018-6-14
### Removed
- Removed sending only specific parameters to orders api, every parameter will be sent as it is , validation is done on API.

### Deprecated
- Removing validations on SDK, all parameters will be sent as it is to all apis respectively

## 1.7.0 - 2018-2-20
### Added
- Static method to validate webhook signature (https://github.com/razorpay/razorpay-node/wiki#webhooks)

### Deprecated
- Deprecated sending only specific parameters to orders api , rest being ignored

## 1.6.0 - 2017-9-2017
### Added
- More api methods for Virtual Accounts
- Plans API
- Subscriptions API
- Addons API

## 1.5.1 - 2017-9-12
### Added
- Added Invoices api
- Invoices unit tests
- Updated readme and wiki
- Bumped the version to 1.5.0

## 1.4.0 - 2017-8-18
### Added
- Added virtual accounts api
- Virtual Accounts unit tests
- Added promise polyfill
- Updated readme and wiki
- Bumped the version to 1.4.0

## 1.3.0
  - [Feature] Support for Marketplace accounts transfers

## 1.2.1
  - [Bugfix] Don't assume `undefined` values as 0 in the requests

## 1.2.0
  - [Feature] Support for fetching order's payments

## 1.1.0
  - [Feature] Adds Customer & tokens support
  - [Tests] Adds test coverage

## 1.0.0
  - [Docs] Update readme.md
  - [Docs] Adds Changelog

## 0.0.1
  - Initial Release
