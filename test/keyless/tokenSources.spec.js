'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { assert } = require('chai')
const S = require('../../lib/keyless/tokenSources')
const { describeKeyless } = require('./helpers')

const ASSERTION = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ3b3JrbG9hZCJ9.c2ln'

async function rejects(p, re) {
  try { await p } catch (e) { assert.match(e.message, re); assert.notInclude(e.message, ASSERTION); return e }
  assert.fail('expected rejection')
}

describeKeyless('Keyless: token sources', () => {
  describe('kubernetes', () => {
    let dir
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzp-oidc-')) })
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

    it('reads the projected token file on every call (kubelet rotates it)', async () => {
      const file = path.join(dir, 'token')
      fs.writeFileSync(file, `${ASSERTION}\n`)
      const src = S.resolveTokenSource('kubernetes', { tokenPath: file })
      assert.equal(await src(), ASSERTION)
      fs.writeFileSync(file, 'a.b.c')
      assert.equal(await src(), 'a.b.c')
    })

    it('falls back to RAZORPAY_OIDC_TOKEN_FILE and needs a path', async () => {
      const file = path.join(dir, 'token')
      fs.writeFileSync(file, ASSERTION)
      const prev = process.env[S.K8S_TOKEN_FILE_ENV]
      process.env[S.K8S_TOKEN_FILE_ENV] = file
      try {
        assert.equal(await S.resolveTokenSource('kubernetes', {})(), ASSERTION)
        delete process.env[S.K8S_TOKEN_FILE_ENV]
        assert.throws(() => S.resolveTokenSource('kubernetes', {}), /tokenPath/)
      } finally {
        if (prev === undefined) delete process.env[S.K8S_TOKEN_FILE_ENV]; else process.env[S.K8S_TOKEN_FILE_ENV] = prev
      }
    })

    it('a missing or empty file is an error without the path contents', async () => {
      await rejects(S.resolveTokenSource('kubernetes', { tokenPath: path.join(dir, 'nope') })(), /ENOENT/)
      const empty = path.join(dir, 'empty')
      fs.writeFileSync(empty, '')
      await rejects(S.resolveTokenSource('kubernetes', { tokenPath: empty })(), /no usable assertion/)
    })
  })

  describe('gcp', () => {
    it('calls the metadata identity endpoint with the audience and Metadata-Flavor header, no proxy', async () => {
      const calls = []
      const httpClient = { get: async (url, cfg) => { calls.push({ url, cfg }); return { data: ASSERTION } } }
      const src = S.resolveTokenSource('gcp', { httpClient })
      assert.equal(await src(), ASSERTION)
      assert.equal(calls[0].url, 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity')
      assert.deepEqual(calls[0].cfg.params, { audience: 'https://auth.razorpay.com' })
      assert.equal(calls[0].cfg.headers['Metadata-Flavor'], 'Google')
      assert.strictEqual(calls[0].cfg.proxy, false)
      assert.strictEqual(calls[0].cfg.maxRedirects, 0)
    })

    it('reports failures by status only', async () => {
      const httpClient = { get: async () => { const e = new Error(ASSERTION); e.response = { status: 404 }; throw e } }
      await rejects(S.resolveTokenSource('gcp', { httpClient })(), /gcp token source failed: 404/)
    })
  })

  describe('aws', () => {
    it('needs an injected GetWebIdentityToken call', () => {
      assert.throws(() => S.resolveTokenSource('aws', {}), /awsGetWebIdentityToken/)
    })

    it('asks for audience https://auth.razorpay.com, RS256, 60 s, tagged with the pod key thumbprint', async () => {
      const seen = []
      const src = S.resolveTokenSource('aws', { awsGetWebIdentityToken: async (a) => { seen.push(a); return ASSERTION } })
      assert.equal(await src({ jkt: 'JKT123' }), ASSERTION)
      assert.deepEqual(seen[0], {
        audience: 'https://auth.razorpay.com', signingAlgorithm: 'RS256', durationSeconds: 60,
        tags: [{ Key: 'rzp_jkt', Value: 'JKT123' }]
      })
      const src2 = S.resolveTokenSource('aws', { awsGetWebIdentityToken: async () => ({ WebIdentityToken: ASSERTION }) })
      assert.equal(await src2({ jkt: 'JKT123' }), ASSERTION)
      await rejects(src(), /thumbprint/)
    })

    it('does not leak error details', async () => {
      const src = S.resolveTokenSource('aws', { awsGetWebIdentityToken: async () => { const e = new Error(ASSERTION); e.name = 'AccessDenied'; throw e } })
      await rejects(src({ jkt: 'J' }), /aws token source failed: AccessDenied/)
    })
  })

  describe('custom', () => {
    it('uses the function and validates the result', async () => {
      assert.equal(await S.resolveTokenSource(async () => ASSERTION)(), ASSERTION)
      await rejects(S.resolveTokenSource(async () => '')(), /custom token source returned no usable assertion/)
    })

    it('unknown source names are rejected', () => {
      assert.throws(() => S.resolveTokenSource('azure'), /auth.source/)
    })
  })
})
