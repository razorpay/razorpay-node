'use strict'

// End to end: Razorpay client -> local fake exchange (/v3/token) -> local fake
// API. Both servers check every DPoP proof with the shared reference verifier.

const { assert } = require('chai')
const Razorpay = require('../../lib/razorpay')
const {
  describeKeyless, loadReference, fakeAccessToken, decodePayload, dpopHeaders, readBody, listen, sendJson
} = require('./helpers')

describeKeyless('Keyless: end to end against fake exchange and API', function () {
  this.timeout(20000)
  let R, exchange, api
  const state = {}

  function reset() {
    Object.assign(state, {
      exchangeCalls: 0, stsCalls: 0, apiCalls: [], apiSkewS: 0, apiFailNext: null, contentHashes: false,
      exchangeJtis: new Map(), apiJtis: new Map()
    })
  }

  before(async () => {
    R = await loadReference()
    exchange = await listen(async (req, res) => {
      const body = await readBody(req)
      const url = `${exchange.baseUrl}${req.url}`
      const proof = dpopHeaders(req)
      const verdict = R.verifyProof({ method: req.method, url, body }, proof, { now: Math.floor(Date.now() / 1000), seenJtis: state.exchangeJtis })
      if (req.url !== '/v3/token' || !verdict.ok) return sendJson(res, 400, { error: 'invalid_dpop_proof', rzp_code: `EXCH_PROOF_${verdict.reason}` })
      const form = new URLSearchParams(body.toString())
      if (form.get('grant_type') !== 'client_credentials' || !/^aws\.web\.identity\d+$/.test(form.get('client_assertion'))) {
        return sendJson(res, 401, { error: 'invalid_client' })
      }
      state.exchangeCalls++
      const jwk = JSON.parse(Buffer.from(proof[0].split('.')[0], 'base64url').toString()).jwk
      const account = form.get('account_id')
      sendJson(res, 200, {
        access_token: fakeAccessToken({
          client_id: form.get('client_id'),
          merchant_id: account ? account.replace(/^acc_/, '') : 'Owner1',
          mode: form.get('mode'),
          scopes: form.get('scope').split(' '),
          cnf: { jkt: R.jwkThumbprint(jwk) }
        }),
        token_type: 'DPoP', expires_in: 300, scope: form.get('scope'), razorpay_account_id: account || undefined
      }, { 'Cache-Control': 'no-store' })
    })

    api = await listen(async (req, res) => {
      const body = await readBody(req)
      // As Edge builds it: https + Host header + raw request target
      const url = `https://${req.headers.host}${req.url}`
      const auth = req.headers.authorization || ''
      const token = auth.startsWith('DPoP ') ? auth.slice(5) : null
      const now = Math.floor(Date.now() / 1000) + state.apiSkewS
      const dateHeader = { Date: new Date(now * 1000).toUTCString() }
      const call = { method: req.method, url, body: body.toString(), auth, proof: dpopHeaders(req) }
      state.apiCalls.push(call)
      if (!token) return sendJson(res, 401, { error: { code: 'BAD_REQUEST_ERROR', reason: 'no_dpop' } })
      const v = R.verifyProof({ method: req.method, url, body }, call.proof, {
        now, seenJtis: state.apiJtis, accessToken: token, cnfJkt: decodePayload(token).cnf.jkt
      })
      // contentHashes off (default, D2): reference.mjs still runs check 6, so a
      // proof that passed checks 1-5 stops there; accept exactly that.
      const ok = v.ok || (!state.contentHashes && v.check === 6)
      call.verdict = v
      if (!ok) return sendJson(res, 401, { error: { code: 'BAD_REQUEST_ERROR', description: 'proof rejected', reason: v.reason } }, dateHeader)
      if (state.apiFailNext) {
        const f = state.apiFailNext
        state.apiFailNext = null
        return sendJson(res, f.status, f.body, dateHeader)
      }
      sendJson(res, 200, { merchant_id: decodePayload(token).merchant_id, method: req.method, path: req.url }, dateHeader)
    })
  })

  after(() => { exchange.close(); api.close() })
  beforeEach(reset)

  function client(extra = {}) {
    return new Razorpay({
      auth: Object.assign({
        type: 'workload',
        clientId: 'Kq3mN8xYt2PwLd',
        source: 'aws',
        awsGetWebIdentityToken: async ({ tags }) => {
          assert.equal(tags[0].Key, 'rzp_jkt')
          return { WebIdentityToken: `aws.web.identity${++state.stsCalls}` }
        },
        mode: 'test',
        scopes: ['orders_read', 'orders_create'],
        exchangeUrl: `${exchange.baseUrl}/v3/token`,
        apiUrl: api.baseUrl
      }, extra)
    })
  }

  it('GET with query: DPoP auth, proof with ath, no rzp_* by default (RS256)', async () => {
    const rzp = client()
    const out = await rzp.orders.all({ count: 2, skip: 0 })
    assert.equal(out.merchant_id, 'Owner1')
    const call = state.apiCalls[0]
    assert.match(call.auth, /^DPoP /)
    assert.include(call.url, '?count=2&skip=0')
    const [h, p] = call.proof[0].split('.').slice(0, 2).map((x) => JSON.parse(Buffer.from(x, 'base64url').toString()))
    assert.equal(h.alg, 'RS256')
    assert.deepEqual(Object.keys(p), ['htm', 'htu', 'iat', 'jti', 'ath'])
    assert.equal(p.htu, `https://${api.baseUrl.slice('http://'.length)}/v1/orders`)
    assert.equal(call.verdict.check, 6, 'checks 1-5 passed')
  })

  it('contentHashes: true sends rzp_bh/rzp_qh over the exact bytes; reference accepts fully', async () => {
    state.contentHashes = true
    const rzp = client({ contentHashes: true, algorithm: 'ES256' })
    await rzp.orders.create({ amount: 50000, currency: 'INR', receipt: 'r-1', notes: { reason: 'रिफंड ✓' } })
    await rzp.orders.all({ count: 1 })
    assert.deepEqual(state.apiCalls.map((c) => c.verdict), [{ ok: true }, { ok: true }])
  })

  it('one exchange serves many concurrent calls (single flight)', async () => {
    const rzp = client()
    await Promise.all(Array.from({ length: 8 }, () => rzp.orders.all({ count: 1 })))
    assert.equal(state.exchangeCalls, 1)
    assert.equal(state.apiCalls.length, 8)
  })

  it('two merchants (connected app) each get their own credential', async () => {
    const a = client({ accountId: 'acc_MerchA' })
    const b = client({ accountId: 'acc_MerchB' })
    const [ra, rb] = await Promise.all([a.orders.all(), b.orders.all()])
    assert.equal(ra.merchant_id, 'MerchA')
    assert.equal(rb.merchant_id, 'MerchB')
    assert.equal(state.exchangeCalls, 2)
  })

  it('clock skew: 401 dpop_clock_skew -> offset from Date, one retry (also for POST)', async () => {
    const rzp = client()
    await rzp.orders.all() // fetch credential while clocks agree
    state.apiCalls = []
    state.apiSkewS = 300
    const out = await rzp.orders.create({ amount: 100, currency: 'INR' })
    assert.equal(out.method, 'POST')
    assert.equal(state.apiCalls.length, 2)
    assert.equal(state.apiCalls[0].verdict.reason, 'dpop_clock_skew')
    const jtis = state.apiCalls.map((c) => JSON.parse(Buffer.from(c.proof[0].split('.')[1], 'base64url').toString()).jti)
    assert.notEqual(jtis[0], jtis[1], 'fresh proof on retry')
  })

  it('POST is not retried on other failures', async () => {
    const rzp = client()
    state.apiFailNext = { status: 500, body: { error: { code: 'SERVER_ERROR', description: 'boom' } } }
    try {
      await rzp.orders.create({ amount: 100, currency: 'INR' })
      assert.fail('expected error')
    } catch (e) {
      assert.equal(e.statusCode, 500)
    }
    state.apiFailNext = { status: 401, body: { error: { code: 'BAD_REQUEST_ERROR', reason: 'dpop_replay' } } }
    try { await rzp.orders.create({ amount: 100, currency: 'INR' }) } catch (e) { assert.equal(e.statusCode, 401) }
    assert.equal(state.apiCalls.length, 2)
  })

  it('exchange refusal surfaces as an SDK error without the assertion', async () => {
    const rzp = client({ awsGetWebIdentityToken: async () => 'wrong.web.identity' })
    try {
      await rzp.orders.all()
      assert.fail('expected error')
    } catch (e) {
      assert.equal(e.statusCode, 401)
      assert.equal(e.error.code, 'invalid_client')
      assert.notInclude(JSON.stringify(e), 'wrong.web.identity')
    }
    assert.equal(state.apiCalls.length, 0)
  })

  it('key_id/key_secret behaviour is unchanged (Basic auth, no DPoP)', async () => {
    const rzp = new Razorpay({ key_id: 'key_example', key_secret: 'example' })
    assert.equal(rzp.api.rq.defaults.auth.username, 'key_example')
    assert.isUndefined(rzp.api.rq.defaults.headers.DPoP)
    assert.throws(() => new Razorpay({ key_id: 'k', auth: { type: 'workload' } }), /cannot be combined/)
    assert.throws(() => new Razorpay({ auth: { type: 'oidc' } }), /workload/)
  })
})
