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

  it('supports RS256 (2048-bit, e=AQAB)', function () {
    this.timeout(10000)
    const k = new SenderKey({ alg: 'RS256' })
    assert.deepEqual(Object.keys(k.publicJwk), ['e', 'kty', 'n'])
    assert.equal(k.publicJwk.e, 'AQAB')
    assert.equal(Buffer.from(k.publicJwk.n, 'base64url').length, 256)
  })

  it('rejects every other algorithm, ES256 included, and short RSA keys', () => {
    assert.throws(() => new SenderKey({ alg: 'ES256' }), /Unsupported.*only RS256/)
    assert.throws(() => new SenderKey({ alg: 'HS256' }), /Unsupported/)
    assert.throws(() => new SenderKey({ alg: 'none' }), /Unsupported/)
    assert.throws(() => new SenderKey({ alg: 'RS256', modulusLength: 1024 }), /2048/)
  })

  it('thumbprint is RFC 7638 and matches the reference', async function () {
    this.timeout(10000)
    const R = await loadReference()
    const k = new SenderKey()
    assert.equal(k.thumbprint, jwkThumbprint(k.publicJwk))
    assert.equal(k.thumbprint, R.jwkThumbprint(k.publicJwk))
    assert.match(k.thumbprint, /^[A-Za-z0-9_-]{43}$/)
  })

  it('each key is fresh', function () {
    this.timeout(10000)
    assert.notEqual(new SenderKey().thumbprint, new SenderKey().thumbprint)
  })

  it('never exposes private material through JSON, inspect or properties', function () {
    this.timeout(10000)
    const k = new SenderKey()
    const surfaces = [JSON.stringify(k), util.inspect(k, { showHidden: true, depth: 5 }), JSON.stringify(Object.assign({}, k))]
    for (const s of surfaces) {
      assert.notInclude(s, '"d"')
      assert.notInclude(s, 'PRIVATE')
    }
    assert.notProperty(k.publicJwk, 'd')
    assert.isFrozen(k)
  })

  it('RS256 signatures are PKCS#1 v1.5 over SHA-256 (256 bytes for 2048-bit keys)', function () {
    this.timeout(10000)
    assert.equal(new SenderKey().sign('a.b').length, 256)
  })
})
