'use strict'

const util = require('util')
const { assert } = require('chai')
const SenderKey = require('../../lib/keyless/senderKey')
const { jwkThumbprint } = require('../../lib/keyless/dpop')
const { describeKeyless, loadReference } = require('./helpers')

describeKeyless('Keyless: sender key', () => {
  it('defaults to RS256 (slice decision D4)', function () {
    this.timeout(10000)
    assert.equal(new SenderKey().alg, 'RS256')
  })

  it('ES256 option on P-256 with a public-only canonical JWK', () => {
    const k = new SenderKey({ alg: 'ES256' })
    assert.equal(k.alg, 'ES256')
    assert.deepEqual(Object.keys(k.publicJwk), ['crv', 'kty', 'x', 'y'])
    assert.equal(k.publicJwk.crv, 'P-256')
  })

  it('supports RS256 (2048-bit, e=AQAB)', function () {
    this.timeout(10000)
    const k = new SenderKey({ alg: 'RS256' })
    assert.deepEqual(Object.keys(k.publicJwk), ['e', 'kty', 'n'])
    assert.equal(k.publicJwk.e, 'AQAB')
    assert.equal(Buffer.from(k.publicJwk.n, 'base64url').length, 256)
  })

  it('rejects other algorithms and short RSA keys', () => {
    assert.throws(() => new SenderKey({ alg: 'HS256' }), /Unsupported/)
    assert.throws(() => new SenderKey({ alg: 'none' }), /Unsupported/)
    assert.throws(() => new SenderKey({ alg: 'RS256', modulusLength: 1024 }), /2048/)
  })

  it('thumbprint is RFC 7638 and matches the reference', async () => {
    const R = await loadReference()
    for (const alg of ['ES256', 'RS256']) {
      const k = new SenderKey({ alg })
      assert.equal(k.thumbprint, jwkThumbprint(k.publicJwk))
      assert.equal(k.thumbprint, R.jwkThumbprint(k.publicJwk))
      assert.match(k.thumbprint, /^[A-Za-z0-9_-]{43}$/)
    }
  })

  it('each key is fresh', () => {
    assert.notEqual(new SenderKey({ alg: 'ES256' }).thumbprint, new SenderKey({ alg: 'ES256' }).thumbprint)
  })

  it('never exposes private material through JSON, inspect or properties', () => {
    const k = new SenderKey({ alg: 'ES256' })
    const surfaces = [JSON.stringify(k), util.inspect(k, { showHidden: true, depth: 5 }), JSON.stringify(Object.assign({}, k))]
    for (const s of surfaces) {
      assert.notInclude(s, '"d"')
      assert.notInclude(s, 'PRIVATE')
    }
    assert.notProperty(k.publicJwk, 'd')
    assert.isFrozen(k)
  })

  it('ES256 signatures are raw R||S (64 bytes)', () => {
    assert.equal(new SenderKey({ alg: 'ES256' }).sign('a.b').length, 64)
  })
})
