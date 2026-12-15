'use strict'

// In-memory DPoP sender key. The private half never leaves this module: it is
// held in a WeakMap (not a property), is never exported, serialised or written
// to disk, and toJSON / inspect show only the public thumbprint.

const crypto = require('crypto')
const util = require('util')
const { ALLOWED_ALGS, DEFAULT_ALG, publicJwkFor, jwkThumbprint } = require('./dpop')

const privateKeys = new WeakMap()

class SenderKey {
  // RS256 only (RSA, e = 65537, at least 2048 bits): the only proof algorithm Edge and
  // auth-service accept.
  constructor({ alg = DEFAULT_ALG, modulusLength = 2048 } = {}) {
    if (!ALLOWED_ALGS.includes(alg)) {
      throw new Error(`Unsupported sender key algorithm ${alg}; only ${ALLOWED_ALGS.join(', ')} is accepted`)
    }
    if (modulusLength < 2048) {
      throw new Error('RS256 sender keys must be at least 2048 bits')
    }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength, publicExponent: 65537 })

    privateKeys.set(this, privateKey)
    this.alg = alg
    this.publicJwk = Object.freeze(publicJwkFor(publicKey.export({ format: 'jwk' })))
    this.thumbprint = jwkThumbprint(this.publicJwk)
    this.createdAt = Date.now()
    Object.freeze(this)
  }

  // RSASSA-PKCS1-v1_5 / SHA-256.
  sign(input) {
    return crypto.sign('sha256', Buffer.from(input), privateKeys.get(this))
  }

  toJSON() {
    return { alg: this.alg, jkt: this.thumbprint }
  }

  [util.inspect.custom]() {
    return `SenderKey { alg: '${this.alg}', jkt: '${this.thumbprint}' }`
  }
}

module.exports = SenderKey
