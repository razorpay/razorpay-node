'use strict'

// Contract tests: the SDK against the exact response bodies of the real servers.
//
// auth-service (POST /v3/token):
//   app/Http/Controllers/KeylessTokenController.php
//   app/Models/Keyless/ExchangeService.php (issue())
//   app/Models/Keyless/ExchangeError.php (STATUS, DESCRIPTION)
//   config/keyless.php ('htu' => env('KEYLESS_TOKEN_HTU', 'https://auth.razorpay.com/v3/token'))
// Edge (kong-plugin-jwt-x):
//   kong/plugins/jwt-x/dpop/response.lua (DESCRIPTIONS, body via http-signature-auth error_body)
//   kong/plugins/jwt-x/dpop/constants.lua (WWW_AUTHENTICATE, reasons)
//   kong/plugins/jwt-x/dpop/access.lua (403, 503 SERVER_ERROR bodies; HTU_SCHEME "https")
//   kong/plugins/jwt-x/dpop/htu.lua (from_request)
// Bodies below are copied from those files; do not edit them to make a test pass.

const { assert } = require('chai')
const Razorpay = require('../../lib/razorpay')
const { CredentialProvider, KeylessError } = require('../../lib/keyless/credentialProvider')
const { clockSkewRejected, edgeError, apiHtu } = require('../../lib/keyless/signer')
const { htuFromUrl, normaliseHtu } = require('../../lib/keyless/dpop')
const { describeKeyless, fakeAccessToken, decodePayload, readBody, listen, sendJson } = require('./helpers')

// ---- auth-service ExchangeError::STATUS / DESCRIPTION, toResponseBody() ----
const EXCHANGE_ERRORS = {
  invalid_request: [400, 'The request is missing a parameter or is malformed.'],
  unsupported_grant_type: [400, 'The grant type is not supported.'],
  invalid_client: [401, 'Client authentication failed.'],
  invalid_dpop_proof: [400, 'The DPoP proof is invalid.'],
  invalid_scope: [400, 'The requested scope is invalid.'],
  temporarily_unavailable: [503, 'The service is temporarily unavailable. Retry later.']
}
const exchangeErrorBody = (error) => ({ error, error_description: EXCHANGE_ERRORS[error][1] })
const exchangeErrorHeaders = (error) => Object.assign(
  { 'cache-control': 'no-store', pragma: 'no-cache' },
  EXCHANGE_ERRORS[error][0] === 401 ? { 'www-authenticate': `DPoP error="${error}", algs="RS256 ES256"` } : {})

// ---- Edge response.lua DESCRIPTIONS + http-signature-auth error_body ----
const EDGE_DESCRIPTIONS = {
  dpop_malformed: 'The DPoP proof is missing or malformed',
  dpop_invalid_signature: 'The DPoP proof signature is invalid',
  dpop_htm_htu_mismatch: 'The DPoP proof does not match the request method or URL',
  dpop_clock_skew: 'The DPoP proof was created outside the allowed time window',
  dpop_binding_mismatch: 'The DPoP proof is not bound to this access token',
  dpop_content_mismatch: 'The DPoP proof does not match the request body or query',
  dpop_replay: 'The DPoP proof was already used',
  scope_not_allowed: 'This API is not available to a DPoP access token',
  dpop_required: 'This API needs a DPoP access token and proof',
  identity_suspended: 'The workload identity of this access token is not active',
  ip_not_allowed: 'The request does not come from an IP address allowed for this workload identity'
}
const edgeBody = (reason) => ({
  error: { code: 'BAD_REQUEST_ERROR', description: EDGE_DESCRIPTIONS[reason], source: 'NA', step: 'NA', reason, metadata: {} }
})
const EDGE_WWW_AUTHENTICATE = 'DPoP algs="ES256 RS256"'
const EDGE_503_CLIENT_STORE = { error: { code: 'SERVER_ERROR', description: 'The service is temporarily unavailable' } }
const EDGE_503_REPLAY_STORE = {
  error: { code: 'SERVER_ERROR', description: 'The service is temporarily unavailable. Retry with an Idempotency-Key header.' }
}

// Edge htu.lua from_request("https", Host, request_uri), origin-form only.
function edgeHtu(host, requestUri) {
  const q = requestUri.indexOf('?')
  return normaliseHtu('https', host, q === -1 ? requestUri : requestUri.slice(0, q))
}

const proofClaims = (proof) => JSON.parse(Buffer.from(proof.split('.')[1], 'base64url').toString())

// Fake /v3/token speaking auth-service's contract.
function exchangeClient(queue, { lifetime = 900 } = {}) {
  const ex = { calls: [] }
  ex.httpClient = {
    post: async (url, body, cfg) => {
      const form = new URLSearchParams(body)
      ex.calls.push({ url, form, proof: cfg.headers.DPoP })
      await new Promise((r) => setImmediate(r))
      const next = queue.shift()
      if (next && next.error) {
        const e = new Error('Request failed')
        e.response = { status: EXCHANGE_ERRORS[next.error][0], data: exchangeErrorBody(next.error), headers: Object.assign(exchangeErrorHeaders(next.error), next.headers || {}) }
        throw e
      }
      const jwk = JSON.parse(Buffer.from(cfg.headers.DPoP.split('.')[0], 'base64url').toString()).jwk
      const scopes = (form.get('scope') || '').split(' ').filter(Boolean)
      // ExchangeService::issue() response body, exactly these four members
      return {
        status: 200,
        data: {
          access_token: fakeAccessToken({
            client_id: form.get('client_id'), mode: form.get('mode'), merchant_id: 'Owner1', scopes,
            scope: scopes.join(' '), cnf: { jkt: require('../../lib/keyless/dpop').jwkThumbprint(jwk) }
          }),
          token_type: 'DPoP',
          expires_in: lifetime,
          scope: scopes.join(' ')
        }
      }
    }
  }
  return ex
}

function makeProvider(ex, extra = {}) {
  const clock = { t: 1765432100000 }
  const sleeps = []
  const assertions = []
  let n = 0
  const p = new CredentialProvider(Object.assign({
    clientId: 'Kq3mN8xYt2PwLd',
    mode: 'test',
    scopes: ['orders_read', 'orders_create'],
    algorithm: 'ES256',
    tokenSource: async () => { const a = `h.aws${++n}.s`; assertions.push(a); return a },
    httpClient: ex.httpClient,
    now: () => clock.t,
    sleep: async (ms) => { sleeps.push(ms) },
    random: () => 0
  }, extra))
  return { p, clock, sleeps, assertions }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describeKeyless('Keyless contract: auth-service /v3/token', () => {
  it('success body {access_token, token_type "DPoP", expires_in, scope} is accepted', async () => {
    const ex = exchangeClient([])
    const { p, clock } = makeProvider(ex)
    const cred = await p.getCredential()
    assert.equal(cred.scope, 'orders_create orders_read')
    assert.equal(cred.expiresAt, clock.t + 900000 - 10000)
    assert.equal(decodePayload(cred.accessToken).cnf.jkt, cred.key.thumbprint)
  })

  for (const [error, [status, description]] of Object.entries(EXCHANGE_ERRORS)) {
    it(`${status} ${error} -> KeylessError with the exact code, description and retryability`, async () => {
      const queue = [{ error }, { error }, { error }]
      const ex = exchangeClient(queue)
      const { p } = makeProvider(ex)
      let err
      try { await p.getCredential() } catch (e) { err = e }
      assert.instanceOf(err, KeylessError)
      assert.instanceOf(err, Razorpay.KeylessError)
      assert.equal(err.status, status)
      assert.equal(err.statusCode, status)
      assert.equal(err.source, 'exchange')
      assert.equal(err.code, error)
      assert.equal(err.reason, error)
      assert.equal(err.error.description, description)
      const retryable = error === 'temporarily_unavailable'
      assert.equal(err.retryable, retryable)
      // invalid_dpop_proof without a Date header that moves the clock is not retried
      assert.equal(ex.calls.length, retryable ? 3 : 1)
      assert.notInclude(JSON.stringify(err) + err.message, 'h.aws')
    })
  }

  it('503 temporarily_unavailable: retries with backoff and a fresh AWS token per attempt', async () => {
    const ex = exchangeClient([{ error: 'temporarily_unavailable' }, { error: 'temporarily_unavailable' }])
    const { p, sleeps } = makeProvider(ex)
    await p.getCredential()
    assert.equal(ex.calls.length, 3)
    assert.deepEqual(sleeps, [100, 200])
    const sent = ex.calls.map((c) => c.form.get('client_assertion'))
    assert.equal(new Set(sent).size, 3, 'never the same AWS token twice')
    const jtis = ex.calls.map((c) => proofClaims(c.proof).jti)
    assert.equal(new Set(jtis).size, 3, 'fresh proof per attempt')
  })

  it('503 temporarily_unavailable during background renewal keeps the current token', async () => {
    const queue = []
    const ex = exchangeClient(queue)
    const { p, clock } = makeProvider(ex, { maxAttempts: 1 })
    const first = await p.getCredential()
    clock.t += 700 * 1000 // past 2/3 of 900 s
    queue.push({ error: 'temporarily_unavailable' })
    assert.equal((await p.getCredential()).accessToken, first.accessToken)
    await tick()
    assert.equal(ex.calls.length, 2)
    assert.equal((await p.getCredential()).accessToken, first.accessToken, 'still served after the failed renewal')
  })

  it('an assertion that already got a token is never sent again (EXCH_ASSERTION_REPLAY)', async () => {
    const ex = exchangeClient([{ error: 'temporarily_unavailable' }])
    const { p, clock } = makeProvider(ex, { tokenSource: async () => 'h.same.s', maxAttempts: 2 })
    await p.getCredential() // 503 then 200: a refused assertion may be retried
    assert.equal(ex.calls.length, 2)
    clock.t += 900 * 1000
    let err
    try { await p.getCredential() } catch (e) { err = e }
    assert.equal(err.reason, 'assertion_reused')
    assert.equal(ex.calls.length, 2, 'not sent')
  })

  it('htu: the proof names the exchange URL normalised like Htu::fromUrl(KEYLESS_TOKEN_HTU)', async () => {
    const cases = [
      ['https://auth.razorpay.com/v3/token', 'https://auth.razorpay.com/v3/token'], // config default
      ['https://AUTH.razorpay.com:443/v3/token', 'https://auth.razorpay.com/v3/token'],
      ['https://auth.example.test:8443/v3/token', 'https://auth.example.test:8443/v3/token'],
      ['http://localhost:8080/v3/token', 'http://localhost:8080/v3/token']
    ]
    for (const [exchangeUrl, configHtu] of cases) {
      const ex = exchangeClient([])
      const { p } = makeProvider(ex, { exchangeUrl })
      await p.getCredential()
      assert.equal(ex.calls[0].url, exchangeUrl)
      assert.equal(proofClaims(ex.calls[0].proof).htu, htuFromUrl(configHtu), exchangeUrl)
    }
  })
})

describeKeyless('Keyless contract: Edge (jwt-x dpop)', function () {
  this.timeout(20000)
  let api
  const state = { reply: null, calls: [] }

  before(async () => {
    api = await listen(async (req, res) => {
      await readBody(req)
      state.calls.push({ method: req.method, host: req.headers.host, url: req.url, proof: req.headers.dpop })
      const r = state.reply.shift ? state.reply.shift() : state.reply
      if (!r) return sendJson(res, 200, { ok: true })
      sendJson(res, r.status, r.body, r.headers || {})
    })
  })
  after(() => api.close())
  beforeEach(() => { state.calls = []; state.reply = [] })

  // A Razorpay client whose provider talks to the contract fake exchange.
  function keylessClient(apiUrl = api.baseUrl) {
    const API = require('../../lib/api')
    const ex = exchangeClient([])
    let n = 0
    const provider = new CredentialProvider({
      clientId: 'Kq3mN8xYt2PwLd', mode: 'test', scopes: ['orders_read'], algorithm: 'ES256',
      tokenSource: async () => `h.edge${++n}.s`, httpClient: ex.httpClient
    })
    const rzp = new Razorpay({ key_id: 'placeholder' })
    rzp.api = new API({ hostUrl: apiUrl, ua: 'test', keyless: provider })
    rzp.addResources()
    return { rzp, ex, provider }
  }

  const reasons401 = ['dpop_malformed', 'dpop_invalid_signature', 'dpop_htm_htu_mismatch', 'dpop_binding_mismatch',
    'dpop_content_mismatch', 'dpop_replay', 'identity_suspended', 'ip_not_allowed', 'dpop_required']
  for (const reason of reasons401) {
    it(`401 ${reason} -> KeylessError(reason, status 401, not retryable), not retried`, async () => {
      const { rzp } = keylessClient()
      state.reply = [{ status: 401, body: edgeBody(reason), headers: { 'WWW-Authenticate': EDGE_WWW_AUTHENTICATE } }]
      let err
      try { await rzp.orders.create({ amount: 100, currency: 'INR' }) } catch (e) { err = e }
      assert.instanceOf(err, Razorpay.KeylessError)
      assert.equal(err.source, 'edge')
      assert.equal(err.reason, reason)
      assert.equal(err.status, 401)
      assert.equal(err.statusCode, 401)
      assert.equal(err.retryable, false)
      assert.equal(err.wwwAuthenticate, EDGE_WWW_AUTHENTICATE)
      assert.deepEqual(err.error, edgeBody(reason).error)
      assert.equal(state.calls.length, 1)
    })
  }

  it('403 scope_not_allowed -> KeylessError', async () => {
    const { rzp } = keylessClient()
    state.reply = [{ status: 403, body: edgeBody('scope_not_allowed') }]
    let err
    try { await rzp.orders.all() } catch (e) { err = e }
    assert.instanceOf(err, KeylessError)
    assert.equal(err.reason, 'scope_not_allowed')
    assert.equal(err.status, 403)
    assert.equal(err.retryable, false)
  })

  it('503 SERVER_ERROR (replay / client store down) -> retryable KeylessError; a POST is not retried', async () => {
    for (const body of [EDGE_503_REPLAY_STORE, EDGE_503_CLIENT_STORE]) {
      const { rzp } = keylessClient()
      state.calls = []
      state.reply = [{ status: 503, body, headers: { 'WWW-Authenticate': EDGE_WWW_AUTHENTICATE } }]
      let err
      try { await rzp.orders.create({ amount: 100, currency: 'INR' }) } catch (e) { err = e }
      assert.instanceOf(err, KeylessError)
      assert.equal(err.status, 503)
      assert.equal(err.code, 'SERVER_ERROR')
      assert.isNull(err.reason)
      assert.isTrue(err.retryable)
      assert.equal(err.error.description, body.error.description)
      assert.equal(state.calls.length, 1, 'the SDK never retries a write itself')
    }
  })

  it('API errors that are not Edge DPoP refusals keep the plain { statusCode, error } shape', async () => {
    const { rzp } = keylessClient()
    const apiErr = { error: { code: 'BAD_REQUEST_ERROR', description: 'The amount must be at least INR 1.00', source: 'business', step: 'payment_initiation', reason: 'input_validation_failed', metadata: {} } }
    state.reply = [{ status: 400, body: apiErr }, { status: 503, body: { error: { code: 'SERVER_ERROR', description: 'x' } } }]
    for (const expected of [400, 503]) {
      let err
      try { await rzp.orders.create({ amount: 1, currency: 'INR' }) } catch (e) { err = e }
      assert.notInstanceOf(err, Error)
      assert.equal(err.statusCode, expected)
    }
  })

  it('clock-skew retry keys on error.reason === "dpop_clock_skew" only', () => {
    const date = { date: new Date().toUTCString() }
    assert.isTrue(clockSkewRejected({ status: 401, data: edgeBody('dpop_clock_skew'), headers: date }))
    assert.isTrue(clockSkewRejected({ status: 401, data: JSON.stringify(edgeBody('dpop_clock_skew')), headers: date }))
    const desc = edgeBody('dpop_replay'); desc.error.description = 'dpop_clock_skew'
    assert.isFalse(clockSkewRejected({ status: 401, data: desc, headers: date }))
    assert.isFalse(clockSkewRejected({ status: 401, data: edgeBody('dpop_replay'), headers: { 'www-authenticate': 'DPoP error="dpop_clock_skew"' } }))
    assert.isFalse(clockSkewRejected({ status: 401, data: { error: { reason: 'dpop_clock_skew_v2' } }, headers: date }))
    assert.isFalse(clockSkewRejected({ status: 403, data: edgeBody('dpop_clock_skew'), headers: date }))
    assert.isNull(edgeError({ status: 401, data: { error: { code: 'BAD_REQUEST_ERROR', reason: 'something_else' } }, headers: {} }))
    assert.isNull(edgeError({ status: 503, data: EDGE_503_CLIENT_STORE, headers: {} }), 'a 503 without the DPoP challenge is not Edge DPoP')
  })

  it('401 dpop_clock_skew -> one retry with the Date header offset, then a typed error', async () => {
    const { rzp, provider } = keylessClient()
    const skewed = { date: new Date(Date.now() + 120000).toUTCString(), 'WWW-Authenticate': EDGE_WWW_AUTHENTICATE }
    state.reply = [{ status: 401, body: edgeBody('dpop_clock_skew'), headers: skewed }]
    await rzp.orders.all()
    assert.equal(state.calls.length, 2)
    assert.closeTo(provider.clockOffsetMs, 120000, 2000)
    state.calls = []
    state.reply = [
      { status: 401, body: edgeBody('dpop_clock_skew'), headers: { date: new Date(Date.now() + 240000).toUTCString() } },
      { status: 401, body: edgeBody('dpop_clock_skew'), headers: { date: new Date(Date.now() + 240000).toUTCString() } }
    ]
    let err
    try { await rzp.orders.all() } catch (e) { err = e }
    assert.equal(state.calls.length, 2, 'only one retry')
    assert.equal(err.reason, 'dpop_clock_skew')
  })

  it('htu equals what Edge builds: https + Host header + raw path, custom ports included', async () => {
    const port = api.baseUrl.split(':').pop()
    const bases = [api.baseUrl]
    // An upper-case Host header, when localhost reaches the IPv4-only fake API
    // (Node 17+ may resolve it to ::1 first; the static cases below cover case).
    const { address } = await require('dns').promises.lookup('localhost')
    if (address === '127.0.0.1') bases.push(`http://LOCALHOST:${port}`)
    for (const base of bases) {
      const { rzp } = keylessClient(base)
      state.calls = []
      await rzp.orders.all({ count: 1 })
      await rzp.orders.fetch('order_A%2Fb')
      for (const c of state.calls) {
        assert.equal(proofClaims(c.proof).htu, edgeHtu(c.host, c.url), `${base} ${c.url}`)
      }
    }
    const cases = [
      ['https://api.razorpay.com/v1/orders', 'https://api.razorpay.com/v1/orders'],
      ['https://API.razorpay.com:443/v1/orders?x=1', 'https://api.razorpay.com/v1/orders'],
      ['https://api.example.test:8443/v1/orders', 'https://api.example.test:8443/v1/orders'],
      ['http://127.0.0.1:8080/v1/orders', 'https://127.0.0.1:8080/v1/orders'],
      ['http://api.example.test/v1/orders', 'https://api.example.test/v1/orders']
    ]
    for (const [url, htu] of cases) assert.equal(apiHtu(new URL(url)), htu, url)
  })
})
