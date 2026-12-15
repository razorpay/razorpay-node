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
  constructor(message) {
    super(message)
    this.name = 'TokenSourceError'
  }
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
// sender key. This SDK does not depend on the AWS SDK, so the call is injected:
//
//   const { STSClient, GetWebIdentityTokenCommand } = require('@aws-sdk/client-sts')
//   const sts = new STSClient({ region: process.env.AWS_REGION }) // regional endpoint; not on the global one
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

function awsSource({ audience = AUDIENCE, awsGetWebIdentityToken, awsSigningAlgorithm = 'RS256', awsDurationSeconds = AWS_DURATION_S } = {}) {
  if (typeof awsGetWebIdentityToken !== 'function') {
    throw new TokenSourceError(
      'aws token source needs auth.awsGetWebIdentityToken: a function that calls STS GetWebIdentityToken ' +
      '(@aws-sdk/client-sts GetWebIdentityTokenCommand) and returns WebIdentityToken; see README')
  }
  return async function awsToken({ jkt } = {}) {
    if (!jkt) throw new TokenSourceError('aws token source needs the sender key thumbprint')
    let out
    try {
      out = await awsGetWebIdentityToken({
        audience,
        signingAlgorithm: awsSigningAlgorithm,
        durationSeconds: awsDurationSeconds,
        tags: [{ Key: AWS_JKT_TAG, Value: jkt }]
      })
    } catch (e) {
      throw new TokenSourceError(`aws token source failed: ${(e && (e.name || e.code)) || 'error'}`)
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
  GCP_IDENTITY_PATH,
  K8S_TOKEN_FILE_ENV,
  TokenSourceError,
  resolveTokenSource,
  kubernetesSource,
  gcpSource,
  awsSource,
  customSource
}
