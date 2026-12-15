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
    describe('built-in @aws-sdk/client-sts call', () => {
      let sends, clients, envRegion, envDefault
      class FakeCommand { constructor(input) { this.input = input } }
      function fakeSts(reply = { WebIdentityToken: ASSERTION }) {
        return {
          GetWebIdentityTokenCommand: FakeCommand,
          STSClient: class {
            constructor(cfg) { this.cfg = cfg; clients.push(cfg) }
            async send(cmd) { sends.push(cmd); if (reply instanceof Error) throw reply; return reply }
          }
        }
      }
      beforeEach(() => {
        sends = []; clients = []
        envRegion = process.env.AWS_REGION; envDefault = process.env.AWS_DEFAULT_REGION
        delete process.env.AWS_REGION; delete process.env.AWS_DEFAULT_REGION
      })
      afterEach(() => {
        S._setAwsStsLoader()
        if (envRegion === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = envRegion
        if (envDefault === undefined) delete process.env.AWS_DEFAULT_REGION; else process.env.AWS_DEFAULT_REGION = envDefault
      })

      it('sends GetWebIdentityTokenCommand with audience, RS256, 60 s and the rzp_jkt tag', async () => {
        S._setAwsStsLoader(() => fakeSts())
        process.env.AWS_REGION = 'ap-south-1'
        const src = S.resolveTokenSource('aws', {})
        assert.equal(await src({ jkt: 'JKT123' }), ASSERTION)
        assert.deepEqual(clients, [{ region: 'ap-south-1' }])
        assert.instanceOf(sends[0], FakeCommand)
        assert.deepEqual(sends[0].input, {
          Audience: ['https://auth.razorpay.com'], SigningAlgorithm: 'RS256', DurationSeconds: 60,
          Tags: [{ Key: 'rzp_jkt', Value: 'JKT123' }]
        })
        await src({ jkt: 'JKT456' })
        assert.equal(clients.length, 1, 'client is created once and reused')
        assert.deepEqual(sends[1].input.Tags, [{ Key: 'rzp_jkt', Value: 'JKT456' }])
      })

      it('takes region from auth.awsRegion over AWS_REGION, then AWS_DEFAULT_REGION, else lets the AWS SDK resolve it', async () => {
        S._setAwsStsLoader(() => fakeSts())
        process.env.AWS_REGION = 'us-east-1'
        await S.resolveTokenSource('aws', { awsRegion: 'ap-southeast-1' })({ jkt: 'J' })
        delete process.env.AWS_REGION
        process.env.AWS_DEFAULT_REGION = 'eu-west-1'
        await S.resolveTokenSource('aws', {})({ jkt: 'J' })
        delete process.env.AWS_DEFAULT_REGION
        await S.resolveTokenSource('aws', {})({ jkt: 'J' })
        assert.deepEqual(clients, [{ region: 'ap-southeast-1' }, { region: 'eu-west-1' }, {}])
      })

      it('uses a caller-supplied awsStsClient', async () => {
        S._setAwsStsLoader(() => fakeSts())
        const mine = { send: async (cmd) => { sends.push(cmd); return { WebIdentityToken: ASSERTION } } }
        assert.equal(await S.resolveTokenSource('aws', { awsStsClient: mine })({ jkt: 'J' }), ASSERTION)
        assert.equal(clients.length, 0)
        assert.instanceOf(sends[0], FakeCommand)
      })

      it('maps STS errors without leaking details, and rejects an empty token', async () => {
        const e = new Error(ASSERTION); e.name = 'OutboundWebIdentityFederationDisabledException'
        S._setAwsStsLoader(() => fakeSts(e))
        await rejects(S.resolveTokenSource('aws', {})({ jkt: 'J' }), /aws token source failed: OutboundWebIdentityFederationDisabledException/)
        S._setAwsStsLoader(() => fakeSts({}))
        await rejects(S.resolveTokenSource('aws', {})({ jkt: 'J' }), /aws token source returned no usable assertion/)
      })

      it('throws a clear error when @aws-sdk/client-sts is missing or too old', () => {
        S._setAwsStsLoader(() => { const err = new Error("Cannot find module '@aws-sdk/client-sts'"); err.code = 'MODULE_NOT_FOUND'; throw err })
        assert.throws(() => S.resolveTokenSource('aws', {}), /optional peer dependency @aws-sdk\/client-sts: npm install @aws-sdk\/client-sts/)
        S._setAwsStsLoader(() => ({ STSClient: class {} }))
        assert.throws(() => S.resolveTokenSource('aws', {}), /no GetWebIdentityTokenCommand/)
      })

      it('does not load the AWS SDK when an override function is given', () => {
        S._setAwsStsLoader(() => { throw new Error('must not load') })
        S.resolveTokenSource('aws', { awsGetWebIdentityToken: async () => ASSERTION })
        assert.throws(() => S.resolveTokenSource('aws', { awsGetWebIdentityToken: 'x' }), /must be a function/)
      })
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
