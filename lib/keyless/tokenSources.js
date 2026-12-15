'use strict'

// Workload identity token sources. AWS is the POC path; gcp and kubernetes are
// simple, untested-in-production stubs. Each resolves to an async function that
// returns the raw platform assertion (a JWT whose audience is Razorpay's
// exchange). The assertion is a bearer secret for its lifetime: it is never
// logged and never included in an error message.

const fs = require('fs')
const axios = require('axios').default

const AUDIENCE = 'https://auth.razorpay.com'
const GCP_METADATA_HOST = 'http://metadata.google.internal'
const GCP_IDENTITY_PATH = '/computeMetadata/v1/instance/service-accounts/default/identity'
const K8S_TOKEN_FILE_ENV = 'RAZORPAY_OIDC_TOKEN_FILE'

class TokenSourceError extends Error {
  constructor(message, { throttled = false, retryable = false } = {}) {
    super(message)
    this.name = 'TokenSourceError'
    this.throttled = throttled
    this.retryable = retryable || throttled
  }
}

// STS error names that mean "slow down", not "broken".
const AWS_THROTTLE_ERRORS = new Set([
  'ThrottlingException', 'Throttling', 'ThrottledException', 'TooManyRequestsException',
  'RequestLimitExceeded', 'RequestThrottled', 'RequestThrottledException', 'SlowDown'
])

function awsErrorKind(e) {
  const name = (e && (e.name || e.code)) || 'error'
  const status = e && e.$metadata && e.$metadata.httpStatusCode
  const throttled = AWS_THROTTLE_ERRORS.has(name) || status === 429 || !!(e && e.$retryable && e.$retryable.throttling)
  const retryable = throttled || (typeof status === 'number' && status >= 500) ||
    ['TimeoutError', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ServiceUnavailable', 'InternalFailure'].includes(name)
  return { name, throttled, retryable }
}

function checkAssertion(value, source) {
  if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
    throw new TokenSourceError(`${source} token source returned no usable assertion`)
  }
  return value
}

// Kubernetes projected service account token. The kubelet rotates the file,
// so it is read again on every exchange.
function kubernetesSource({ tokenPath } = {}) {
  const path = tokenPath || process.env[K8S_TOKEN_FILE_ENV]
  if (!path) {
    throw new TokenSourceError(
      `kubernetes token source needs auth.tokenPath or ${K8S_TOKEN_FILE_ENV} (the projected serviceAccountToken file with audience ${AUDIENCE})`)
  }
  return async function kubernetesToken() {
    let raw
    try {
      raw = await fs.promises.readFile(path, 'utf8')
    } catch (e) {
      throw new TokenSourceError(`kubernetes token source could not read ${path}: ${e.code || 'error'}`)
    }
    return checkAssertion(raw.trim(), 'kubernetes')
  }
}

// Google Cloud metadata server identity endpoint.
function gcpSource({ audience = AUDIENCE, gcpMetadataHost, httpClient, timeout = 3000 } = {}) {
  const host = gcpMetadataHost || (process.env.GCE_METADATA_HOST ? `http://${process.env.GCE_METADATA_HOST}` : GCP_METADATA_HOST)
  const client = httpClient || axios
  return async function gcpToken() {
    let res
    try {
      res = await client.get(`${host}${GCP_IDENTITY_PATH}`, {
        params: { audience },
        headers: { 'Metadata-Flavor': 'Google' },
        proxy: false, // the metadata server must never be reached through a proxy
        maxRedirects: 0,
        timeout,
        responseType: 'text',
        transformResponse: [(d) => d]
      })
    } catch (e) {
      const status = e && e.response ? e.response.status : (e && e.code) || 'network error'
      throw new TokenSourceError(`gcp token source failed: ${status}`)
    }
    return checkAssertion(String(res.data).trim(), 'gcp')
  }
}

// AWS IAM outbound identity federation: STS GetWebIdentityToken, with the pod
// key thumbprint as a request tag so the exchange can bind the AWS token to the
// sender key. Built in: the SDK calls @aws-sdk/client-sts, an optional peer
// dependency loaded only when source 'aws' is used (key/secret users never pay
// for it). The call is made against the regional STS endpoint (the API is not on
// the global one); region comes from auth.awsRegion, AWS_REGION or
// AWS_DEFAULT_REGION, else the AWS SDK's own resolution (shared config file).
//
// Overrides: auth.awsStsClient (your own STSClient, e.g. custom credentials) or
// auth.awsGetWebIdentityToken (a function doing the call yourself):
//   auth.awsGetWebIdentityToken = async ({ audience, signingAlgorithm, durationSeconds, tags }) =>
//     (await sts.send(new GetWebIdentityTokenCommand({
//       Audience: [audience], SigningAlgorithm: signingAlgorithm,
//       DurationSeconds: durationSeconds, Tags: tags
//     }))).WebIdentityToken
//
// The role needs sts:GetWebIdentityToken and sts:TagGetWebIdentityToken. CLI equivalent:
//   aws sts get-web-identity-token --audience https://auth.razorpay.com \
//     --signing-algorithm RS256 --duration-seconds 60 --tags Key=rzp_jkt,Value=<jkt>
const AWS_JKT_TAG = 'rzp_jkt' // [profile decision] tag key not yet fixed by the spec
const AWS_DURATION_S = 60 // design: 60 s AWS token, used once
const AWS_STS_PACKAGE = '@aws-sdk/client-sts'

let loadAwsSts = () => require(AWS_STS_PACKAGE) // eslint-disable-line global-require

// Test hook: replace the module loader (pass nothing to restore).
function _setAwsStsLoader(fn) {
  loadAwsSts = fn || (() => require(AWS_STS_PACKAGE)) // eslint-disable-line global-require
}

function awsRegionFrom(awsRegion) {
  return awsRegion || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || undefined
}

// Builds the default GetWebIdentityToken call from @aws-sdk/client-sts.
function builtinAwsCall({ awsRegion, awsStsClient } = {}) {
  let sts
  try {
    sts = loadAwsSts()
  } catch (e) {
    throw new TokenSourceError(
      `aws token source needs the optional peer dependency ${AWS_STS_PACKAGE}: ` +
      `npm install ${AWS_STS_PACKAGE} (or pass auth.awsGetWebIdentityToken)`)
  }
  if (!sts || typeof sts.GetWebIdentityTokenCommand !== 'function' || typeof sts.STSClient !== 'function') {
    throw new TokenSourceError(
      `installed ${AWS_STS_PACKAGE} has no GetWebIdentityTokenCommand: upgrade it to a release with outbound identity federation`)
  }
  let client = awsStsClient
  return async function stsGetWebIdentityToken({ audience, signingAlgorithm, durationSeconds, tags }) {
    if (!client) {
      const region = awsRegionFrom(awsRegion)
      client = new sts.STSClient(region ? { region } : {})
    }
    const out = await client.send(new sts.GetWebIdentityTokenCommand({
      Audience: [audience],
      SigningAlgorithm: signingAlgorithm,
      DurationSeconds: durationSeconds,
      Tags: tags
    }))
    return out && out.WebIdentityToken
  }
}

function awsSource({
  audience = AUDIENCE, awsGetWebIdentityToken, awsStsClient, awsRegion,
  awsSigningAlgorithm = 'RS256', awsDurationSeconds = AWS_DURATION_S
} = {}) {
  if (awsGetWebIdentityToken !== undefined && typeof awsGetWebIdentityToken !== 'function') {
    throw new TokenSourceError('auth.awsGetWebIdentityToken must be a function returning WebIdentityToken')
  }
  const call = awsGetWebIdentityToken || builtinAwsCall({ awsRegion, awsStsClient })
  return async function awsToken({ jkt } = {}) {
    if (!jkt) throw new TokenSourceError('aws token source needs the sender key thumbprint')
    let out
    try {
      out = await call({
        audience,
        signingAlgorithm: awsSigningAlgorithm,
        durationSeconds: awsDurationSeconds,
        tags: [{ Key: AWS_JKT_TAG, Value: jkt }]
      })
    } catch (e) {
      const k = awsErrorKind(e)
      throw new TokenSourceError(`aws token source failed: ${k.name}`, { throttled: k.throttled, retryable: k.retryable })
    }
    if (out && typeof out === 'object') out = out.WebIdentityToken
    return checkAssertion(out, 'aws')
  }
}

function customSource(fn) {
  return async function customToken({ jkt } = {}) {
    return checkAssertion(await fn({ audience: AUDIENCE, jkt }), 'custom')
  }
}

function resolveTokenSource(source, options = {}) {
  if (typeof source === 'function') return customSource(source)
  switch (source) {
    case 'kubernetes': return kubernetesSource(options)
    case 'gcp': return gcpSource(options)
    case 'aws': return awsSource(options)
    default:
      throw new TokenSourceError("auth.source must be 'aws', 'gcp', 'kubernetes' or a function returning the assertion")
  }
}

module.exports = {
  AUDIENCE,
  AWS_JKT_TAG,
  AWS_STS_PACKAGE,
  GCP_IDENTITY_PATH,
  K8S_TOKEN_FILE_ENV,
  TokenSourceError,
  AWS_THROTTLE_ERRORS,
  resolveTokenSource,
  kubernetesSource,
  gcpSource,
  awsSource,
  customSource,
  _setAwsStsLoader
}
