'use strict'

const { assert } = require('chai')
const { CredentialProvider } = require('../../lib/keyless/credentialProvider')
const { describeKeyless, loadReference, fakeAccessToken, decodePayload } = require('./helpers')

const EXCHANGE = 'https://auth.razorpay.com/v3/token'

// Fake exchange: records calls, answers with queued responses or a default token.
function fakeExchange({ lifetime = 300 } = {}) {
  const ex = { calls: [], queue: [], counter: 0 }
  ex.httpClient = {
    post: async (url, body, cfg) => {
      const form = new URLSearchParams(body)
      ex.calls.push({ url, body, form, headers: cfg.headers })
      await new Promise((r) => setImmediate(r))
      const next = ex.queue.shift()
      if (next) {
        if (next.error) {
          const e = new Error('http error')
          e.response = { status: next.error, data: next.data || {}, headers: next.headers || {} }
          throw e
        }
        return { data: next }
      }
      ex.counter++
      const proofHeader = JSON.parse(Buffer.from(cfg.headers.DPoP.split('.')[0], 'base64url').toString())
      return {
        data: {
          access_token: fakeAccessToken({
            client_id: form.get('client_id'),
            mode: form.get('mode'),
            merchant_id: (form.get('account_id') || 'acc_Owner').replace(/^acc_/, ''),
            n: ex.counter,
            cnf: { jkt: require('../../lib/keyless/dpop').jwkThumbprint(proofHeader.jwk) }
          }),
          token_type: 'DPoP',
          expires_in: lifetime,
          scope: form.get('scope'),
          razorpay_account_id: form.get('account_id') || undefined
        }
      }
    }
  }
  return ex
}

// The exchange makes assertions single use, so every call returns a new one.
let assertionCounter = 0

function provider(ex, extra = {}) {
  const clock = { t: 1765432100000 }
  const sleeps = []
  const p = new CredentialProvider(Object.assign({
    clientId: 'Kq3mN8xYt2PwLd',
    mode: 'test',
    scopes: ['orders_read', 'orders_create'],
    algorithm: 'RS256',
    tokenSource: async () => `aws.assertion.${++assertionCounter}`,
    httpClient: ex.httpClient,
    now: () => clock.t,
    sleep: async (ms) => { sleeps.push(ms) },
    random: () => 0
  }, extra))
  return { p, clock, sleeps }
}

describeKeyless('Keyless: credential provider', () => {
  it('accepts only RS256 as the sender key algorithm (ES256 is refused by every verifier)', () => {
    const base = { clientId: 'Kq3mN8xYt2PwLd', mode: 'test', tokenSource: async () => 'a' }
    assert.equal(new CredentialProvider(base).algorithm, 'RS256')
    assert.equal(new CredentialProvider(Object.assign({}, base, { algorithm: 'RS256' })).algorithm, 'RS256')
    for (const algorithm of ['ES256', 'HS256', 'none', '']) {
      assert.throws(() => new CredentialProvider(Object.assign({}, base, { algorithm })), /RS256/)
    }
  })

  it('POSTs /v3/token with the spec form fields and a token-request DPoP proof', async () => {
    const R = await loadReference()
    const ex = fakeExchange()
    const seenJkt = []
    const { p, clock } = provider(ex, { accountId: 'acc_A1', tokenSource: async ({ jkt }) => { seenJkt.push(jkt); return 'aws.assertion.jwt' } })
    const cred = await p.getCredential()
    const c = ex.calls[0]
    assert.equal(c.url, EXCHANGE)
    assert.deepEqual(Object.fromEntries(c.form), {
      grant_type: 'client_credentials',
      client_id: 'Kq3mN8xYt2PwLd',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: 'aws.assertion.jwt',
      mode: 'test',
      scope: 'orders_create orders_read',
      account_id: 'acc_A1'
    })
    const res = R.verifyProof({ method: 'POST', url: EXCHANGE, body: c.body }, c.headers.DPoP, { now: Math.floor(clock.t / 1000), seenJtis: new Map() })
    assert.deepEqual(res, { ok: true })
    const claims = JSON.parse(Buffer.from(c.headers.DPoP.split('.')[1], 'base64url').toString())
    assert.notProperty(claims, 'ath')
    assert.equal(seenJkt[0], cred.key.thumbprint)
    assert.equal(decodePayload(cred.accessToken).cnf.jkt, cred.key.thumbprint)
  })

  it('single flight: concurrent callers share one exchange', async () => {
    const ex = fakeExchange()
    const { p } = provider(ex)
    const all = await Promise.all(Array.from({ length: 20 }, () => p.getCredential()))
    assert.equal(ex.calls.length, 1)
    assert.isTrue(all.every((c) => c.accessToken === all[0].accessToken))
  })

  it('renews at two-thirds of the lifetime, in the background, once', async () => {
    const ex = fakeExchange({ lifetime: 300 })
    const { p, clock } = provider(ex)
    const first = await p.getCredential()
    clock.t += 199 * 1000
    assert.equal((await p.getCredential()).accessToken, first.accessToken)
    assert.equal(ex.calls.length, 1)
    clock.t += 2 * 1000 // past 200 s
    const during = await Promise.all(Array.from({ length: 10 }, () => p.getCredential()))
    assert.isTrue(during.every((c) => c.accessToken === first.accessToken), 'serves current while renewing')
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(ex.calls.length, 2, 'one renewal')
    assert.notEqual((await p.getCredential()).accessToken, first.accessToken)
  })

  it('keeps using the current credential if renewal fails, until it expires', async () => {
    const ex = fakeExchange({ lifetime: 300 })
    const { p, clock } = provider(ex, { maxAttempts: 1 })
    const first = await p.getCredential()
    clock.t += 210 * 1000
    ex.queue.push({ error: 503 })
    assert.equal((await p.getCredential()).accessToken, first.accessToken)
    await new Promise((r) => setTimeout(r, 5))
    ex.queue.push({ error: 503 })
    assert.equal((await p.getCredential()).accessToken, first.accessToken)
    clock.t += 85 * 1000 // past expiry (300 s minus 10 s margin)
    ex.queue.push({ error: 503 })
    try {
      await p.getCredential()
      assert.fail('expected failure after expiry')
    } catch (e) {
      assert.equal(e.statusCode, 503)
    }
  })

  it('retries 5xx with backoff, never retries invalid_client, honours Retry-After', async () => {
    const ex = fakeExchange()
    const { p, sleeps } = provider(ex)
    ex.queue.push({ error: 503 }, { error: 502 })
    await p.getCredential()
    assert.equal(ex.calls.length, 3)
    assert.deepEqual(sleeps, [100, 200])

    const ex2 = fakeExchange()
    const b = provider(ex2)
    ex2.queue.push({ error: 401, data: { error: 'invalid_client', rzp_code: 'EXCH_ASSERTION_AUDIENCE' } })
    try { await b.p.getCredential(); assert.fail('expected') } catch (e) {
      assert.equal(e.statusCode, 401)
      assert.equal(e.rzpCode, 'EXCH_ASSERTION_AUDIENCE')
      assert.notInclude(e.message, 'aws.assertion')
    }
    assert.equal(ex2.calls.length, 1)

    const ex3 = fakeExchange()
    const c = provider(ex3)
    ex3.queue.push({ error: 429, headers: { 'retry-after': '2' } })
    await c.p.getCredential()
    assert.deepEqual(c.sleeps, [2000])
  })

  it('stale proof at the exchange: takes the Date header and retries once', async () => {
    const ex = fakeExchange()
    const { p, clock } = provider(ex)
    ex.queue.push({ error: 400, data: { error: 'invalid_dpop_proof' }, headers: { date: new Date(clock.t + 120000).toUTCString() } })
    await p.getCredential()
    assert.equal(ex.calls.length, 2)
    const iat = JSON.parse(Buffer.from(ex.calls[1].headers.DPoP.split('.')[1], 'base64url').toString()).iat
    assert.equal(iat, Math.floor((clock.t + 120000) / 1000))
  })

  it('cache isolation: the key covers mode, client, merchant, scopes and sender key', () => {
    const ex = fakeExchange()
    const base = provider(ex).p
    const key = base.senderKey()
    const k0 = base.cacheKey(key)
    assert.notEqual(provider(ex, { accountId: 'acc_B' }).p.cacheKey(key), k0)
    assert.notEqual(provider(ex, { mode: 'live' }).p.cacheKey(key), k0)
    assert.notEqual(provider(ex, { clientId: 'Other' }).p.cacheKey(key), k0)
    assert.notEqual(provider(ex, { scopes: ['orders_read'] }).p.cacheKey(key), k0)
    assert.notEqual(base.cacheKey(provider(ex).p.senderKey()), k0)
    // scope order does not matter
    assert.equal(provider(ex, { scopes: ['orders_create', 'orders_read'] }).p.cacheKey(key), k0)
  })

  it('two merchants never get each other\'s credential', async () => {
    const ex = fakeExchange()
    const a = provider(ex, { accountId: 'acc_A' }).p
    const b = provider(ex, { accountId: 'acc_B' }).p
    const [ca, cb] = await Promise.all([a.getCredential(), b.getCredential()])
    assert.equal(decodePayload(ca.accessToken).merchant_id, 'A')
    assert.equal(decodePayload(cb.accessToken).merchant_id, 'B')
    assert.equal(decodePayload((await a.getCredential()).accessToken).merchant_id, 'A')
  })

  it('rejects a response for another merchant or another key', async () => {
    const ex = fakeExchange()
    const { p } = provider(ex, { accountId: 'acc_A', maxAttempts: 1 })
    ex.queue.push({ access_token: fakeAccessToken({ merchant_id: 'B' }), token_type: 'DPoP', expires_in: 300, razorpay_account_id: 'acc_B' })
    try { await p.getCredential(); assert.fail('expected') } catch (e) { assert.match(e.message, /razorpay_account_id/) }
    ex.queue.push({ access_token: fakeAccessToken({ cnf: { jkt: 'someone-else' } }), token_type: 'DPoP', expires_in: 300 })
    try { await p.getCredential(); assert.fail('expected') } catch (e) { assert.match(e.message, /cnf.jkt/) }
  })

  it('renewal time is 2/3 of the lifetime minus up to 5% jitter', async () => {
    const ex = fakeExchange({ lifetime: 300 })
    const { p, clock } = provider(ex, { random: () => 1 }) // full jitter: 200 s - 15 s = 185 s
    await p.getCredential()
    clock.t += 184 * 1000
    await p.getCredential()
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(ex.calls.length, 1, 'not before 185 s')
    clock.t += 2 * 1000
    await p.getCredential()
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(ex.calls.length, 2, 'renewed by 186 s')
    const ex2 = fakeExchange({ lifetime: 300 })
    const b = provider(ex2, { random: () => 0 })
    const e = await b.p.getCredential()
    assert.equal(e.renewAt - b.clock.t, 200000)
  })

  it('STS ThrottlingException: retried with a longer backoff, not treated as an outage', async () => {
    const S = require('../../lib/keyless/tokenSources')
    const throttle = () => { const e = new Error('Rate exceeded'); e.name = 'ThrottlingException'; return e }
    let n = 0
    const src = S.awsSource({ awsGetWebIdentityToken: async () => { if (++n <= 2) throw throttle(); return `aws.tok${n}` } })
    const ex = fakeExchange()
    const { p, sleeps } = provider(ex, { tokenSource: src })
    const cred = await p.getCredential()
    assert.ok(cred.accessToken)
    assert.equal(ex.calls.length, 1, 'no exchange was spent on the throttled attempts')
    assert.deepEqual(sleeps, [500, 1000], 'throttle backoff starts at 1 s (half jitter with random 0)')

    // Throttled for longer than one renewal: the current credential keeps being served.
    const ex2 = fakeExchange({ lifetime: 300 })
    let throttled = false
    let m = 0
    const b = provider(ex2, { maxAttempts: 2, tokenSource: S.awsSource({ awsGetWebIdentityToken: async () => { if (throttled) throw throttle(); return `aws.t${++m}` } }) })
    const first = await b.p.getCredential()
    throttled = true
    b.clock.t += 210 * 1000
    assert.equal((await b.p.getCredential()).accessToken, first.accessToken)
    await new Promise((r) => setTimeout(r, 5))
    assert.equal((await b.p.getCredential()).accessToken, first.accessToken)
    const k = b.p.cacheKey(b.p.senderKey())
    const entry = b.p._cache.get(k)
    assert.equal(entry.failures, 1)
    assert.isAtLeast(entry.nextAttemptAt - b.clock.t, 500, 'renewal cool-down after a throttled refresh')

    // Throttling surfaces as a typed, retryable error once nothing valid is left.
    b.clock.t += 100 * 1000
    try { await b.p.getCredential(); assert.fail('expected') } catch (e) {
      assert.equal(e.name, 'KeylessError')
      assert.equal(e.reason, 'token_source_throttled')
      assert.isTrue(e.retryable)
      assert.equal(e.source, 'token_source')
    }
  })

  it('a non-throttling STS error is not retried', async () => {
    const S = require('../../lib/keyless/tokenSources')
    const ex = fakeExchange()
    const { p, sleeps } = provider(ex, { tokenSource: S.awsSource({ awsGetWebIdentityToken: async () => { const e = new Error('x'); e.name = 'AccessDenied'; throw e } }) })
    try { await p.getCredential(); assert.fail('expected') } catch (e) {
      assert.equal(e.reason, 'token_source_error')
      assert.isFalse(e.retryable)
      assert.match(e.message, /AccessDenied/)
    }
    assert.deepEqual(sleeps, [])
    assert.equal(ex.calls.length, 0)
  })

  it('clock offset from the Date header is bounded to +/- 5 minutes', () => {
    const { p, clock } = provider(fakeExchange())
    assert.isTrue(p.adjustClock(new Date(clock.t + 4 * 60000).toUTCString()))
    assert.equal(p.clockOffsetMs, 4 * 60000)
    assert.isFalse(p.adjustClock(new Date(clock.t + 6 * 60000).toUTCString()))
    assert.isFalse(p.adjustClock(new Date(clock.t - 60 * 60000).toUTCString()))
    assert.equal(p.clockOffsetMs, 4 * 60000, 'unchanged by an out-of-bounds Date')
    assert.isFalse(p.adjustClock('not a date'))
    const q = provider(fakeExchange(), { maxClockOffsetMs: 60000 }).p
    assert.isFalse(q.adjustClock(new Date(clock.t + 120000).toUTCString()))
  })
})
