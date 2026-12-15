'use strict'

// Keyless API access: OIDC workload identity + DPoP.
//
//   new Razorpay({ auth: { type: 'workload', clientId, source: 'kubernetes', mode: 'test', scopes: ['orders_read'] } })

const { CredentialProvider, KeylessError, DEFAULT_EXCHANGE_URL } = require('./credentialProvider')
const { resolveTokenSource, AUDIENCE } = require('./tokenSources')
const { installKeylessSigning } = require('./signer')
const SenderKey = require('./senderKey')
const dpop = require('./dpop')

function assertRuntime() {
  const major = Number(process.versions.node.split('.')[0])
  if (!(major >= 16)) throw new Error('keyless auth needs Node.js 16 or later')
}

function createCredentialProvider(auth) {
  assertRuntime()
  if (!auth || auth.type !== 'workload') throw new Error("auth.type must be 'workload'")
  const tokenSource = resolveTokenSource(auth.source, auth)
  return new CredentialProvider(Object.assign({}, auth, {
    tokenSource,
    algorithm: auth.algorithm || dpop.DEFAULT_ALG
  }))
}

module.exports = {
  createCredentialProvider,
  installKeylessSigning,
  CredentialProvider,
  KeylessError,
  SenderKey,
  dpop,
  AUDIENCE,
  DEFAULT_EXCHANGE_URL
}
