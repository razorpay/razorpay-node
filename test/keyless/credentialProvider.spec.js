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

function provider(ex, extra = {}) {
  const clock = { t: 1765432100000 }
  const sleeps = []
  const p = new CredentialProvider(Object.assign({
    clientId: 'Kq3mN8xYt2PwLd',
    mode: 'test',
    scopes: ['orders_read', 'orders_create'],
    algorithm: 'ES256',
    tokenSource: async () => 'aws.assertion.jwt',
    httpClient: ex.httpClient,
    now: () => clock.t,
    sleep: async (ms) => { sleeps.push(ms) },
    random: () => 0
  }, extra))
  return { p, clock, sleeps }
}

describeKeyless('Keyless: credential provider', () => {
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
      assert.notInclude(e.message, 'aws.assertion.jwt')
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
})
