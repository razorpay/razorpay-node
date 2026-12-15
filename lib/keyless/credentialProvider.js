'use strict'

// Exchanges a workload assertion for a DPoP-bound temporary credential at
// POST /v3/token, caches it, and renews it at about two-thirds of its lifetime.

const crypto = require('crypto')
const axios = require('axios').default
const SenderKey = require('./senderKey')
const { createProof, ALLOWED_ALGS, DEFAULT_ALG } = require('./dpop')

const DEFAULT_EXCHANGE_URL = 'https://auth.razorpay.com/v3/token'
const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
const MODES = ['test', 'live']
const RENEW_FRACTION = 2 / 3
const RENEW_JITTER = 0.05 // up to 5% of the lifetime earlier
const MAX_SCOPES = 20
const DAY_MS = 24 * 60 * 60 * 1000

const DEFAULT_MAX_CLOCK_OFFSET_MS = 5 * 60 * 1000 // a Date header further off than this is ignored
const DEFAULT_THROTTLE_BACKOFF_MS = 1000 // STS throttling: back off longer, it is not an outage
const MAX_REFRESH_COOLDOWN_MS = 60 * 1000
const USED_ASSERTIONS_KEPT = 32

/**
 * Every keyless failure the SDK raises: token source (STS), token exchange
 * (auth-service /v3/token) or Edge (401 / 403 / 503 of a DPoP request).
 *
 *  status / statusCode  HTTP status (token source: 503 when retryable, else 500)
 *  source       'token_source' | 'exchange' | 'edge'
 *  code         exchange: OAuth error (invalid_client, temporarily_unavailable, ...);
 *               edge: error.code (BAD_REQUEST_ERROR, SERVER_ERROR); token source: KEYLESS_TOKEN_SOURCE
 *  reason       edge: error.reason (dpop_*, identity_suspended, ip_not_allowed,
 *               dpop_required, scope_not_allowed); exchange: the OAuth error;
 *               token source: token_source_throttled | token_source_error | assertion_reused
 *  retryable    whether trying again later can succeed
 *  error        Razorpay-shaped { code, description, source, step, reason, metadata },
 *               so code reading err.statusCode / err.error keeps working
 *
 * Never carries the platform assertion, the access token, a proof or key material.
 */
class KeylessError extends Error {
  constructor(message, {
    status = 401, code = 'KEYLESS_ERROR', reason, description, retryable = false,
    source = 'exchange', rzpCode, error
  } = {}) {
    super(message)
    this.name = 'KeylessError'
    this.status = status
    this.statusCode = status
    this.code = code
    this.reason = reason || null
    this.retryable = retryable
    this.source = source
    if (rzpCode !== undefined) this.rzpCode = rzpCode
    this.error = error || {
      code, description: description || message, source: 'NA', step: 'NA', reason: this.reason, metadata: {}
    }
  }
}

// Token source failures (STS, metadata server, token file) as KeylessError.
// STS throttling is retryable with a longer backoff; it is not an outage.
function tokenSourceFailure(e) {
  if (e instanceof KeylessError) return e
  const throttled = !!(e && e.throttled)
  const retryable = throttled || !!(e && e.retryable)
  return new KeylessError((e && e.message) || 'token source failed', {
    status: retryable ? 503 : 500,
    code: 'KEYLESS_TOKEN_SOURCE',
    reason: throttled ? 'token_source_throttled' : 'token_source_error',
    retryable,
    source: 'token_source'
  })
}

function decodeJwtPayload(token) {
  const parts = String(token).split('.')
  if (parts.length !== 3) return null
  try {
    const v = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return v && typeof v === 'object' ? v : null
  } catch (e) {
    return null
  }
}

function parseDateHeader(value) {
  if (!value) return null
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : null
}

function normaliseScopes(scopes) {
  const list = Array.isArray(scopes) ? scopes : String(scopes || '').split(/\s+/)
  const out = Array.from(new Set(list.map((s) => String(s).trim()).filter(Boolean))).sort()
  if (out.length > MAX_SCOPES) throw new Error(`at most ${MAX_SCOPES} scopes per credential`)
  return out
}

class CredentialProvider {
  /**
   * clientId, mode ('test' | 'live'), scopes, accountId (connected apps only),
   * tokenSource: async () => assertion.
   * Tunables (tests inject them): exchangeUrl, httpClient, algorithm, now, sleep,
   * random, maxAttempts, baseBackoffMs, maxBackoffMs, maxKeyAgeMs, timeout.
   */
  constructor(opts = {}) {
    if (!opts.clientId) throw new Error('auth.clientId is mandatory for keyless auth')
    if (!MODES.includes(opts.mode)) throw new Error("auth.mode must be 'test' or 'live'")
    if (typeof opts.tokenSource !== 'function') throw new Error('tokenSource must be a function')

    this.clientId = String(opts.clientId)
    this.mode = opts.mode
    this.scopes = normaliseScopes(opts.scopes)
    this.accountId = opts.accountId ? String(opts.accountId) : null
    this.exchangeUrl = opts.exchangeUrl || DEFAULT_EXCHANGE_URL
    this.algorithm = opts.algorithm === undefined ? DEFAULT_ALG : opts.algorithm
    if (!ALLOWED_ALGS.includes(this.algorithm)) {
      throw new Error(`auth.algorithm must be ${ALLOWED_ALGS.join(', ')}: Razorpay accepts RS256 DPoP proofs only`)
    }
    this.contentHashes = opts.contentHashes === true
    this._tokenSource = opts.tokenSource
    this._http = opts.httpClient || axios.create({ timeout: opts.timeout || 10000, maxRedirects: 0 })
    this._now = opts.now || Date.now
    this._sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
    this._random = opts.random || Math.random
    this.maxAttempts = opts.maxAttempts || 3
    this.baseBackoffMs = opts.baseBackoffMs === undefined ? 200 : opts.baseBackoffMs
    this.maxBackoffMs = opts.maxBackoffMs || 5000
    this.maxKeyAgeMs = opts.maxKeyAgeMs || DAY_MS
    this.maxClockOffsetMs = opts.maxClockOffsetMs || DEFAULT_MAX_CLOCK_OFFSET_MS
    this.throttleBackoffMs = opts.throttleBackoffMs || DEFAULT_THROTTLE_BACKOFF_MS

    this.clockOffsetMs = 0
    this._key = null
    this._keyBornAt = 0
    this._cache = new Map()
    this._inflight = new Map()
    this._usedAssertions = [] // SHA-256 digests only, never the assertion
  }

  // Server-corrected time for proof iat.
  nowSeconds() {
    return Math.floor((this._now() + this.clockOffsetMs) / 1000)
  }

  // Sets the offset from a response's Date header. Returns true if it moved.
  // An offset beyond maxClockOffsetMs (default 5 min) is ignored: fix the host clock.
  adjustClock(dateHeader) {
    const server = parseDateHeader(dateHeader)
    if (server === null) return false
    const offset = server - this._now()
    if (Math.abs(offset) > this.maxClockOffsetMs) return false
    const changed = Math.abs(offset - this.clockOffsetMs) >= 1000
    this.clockOffsetMs = offset
    return changed
  }

  senderKey() {
    if (!this._key || this._now() - this._keyBornAt >= this.maxKeyAgeMs) {
      this._key = new SenderKey({ alg: this.algorithm })
      this._keyBornAt = this._now()
    }
    return this._key
  }

  // Everything that decides which credential may be used. The thumbprint pins
  // the credential to the key that can prove possession of it.
  cacheKey(key) {
    return JSON.stringify([this.mode, this.clientId, this.accountId, this.scopes, key.thumbprint])
  }

  /** Returns { accessToken, key, expiresAt } usable now. */
  async getCredential() {
    const key = this.senderKey()
    const k = this.cacheKey(key)
    const t = this._now()
    const entry = this._cache.get(k)
    if (entry && t < entry.renewAt) return entry
    if (entry && t < entry.expiresAt) {
      // Renewal window: renew in the background, keep serving the current one.
      if (t >= entry.nextAttemptAt) this._renew(k, key).catch(() => {})
      return entry
    }
    if (entry) this._cache.delete(k)
    return this._renew(k, key)
  }

  // Single flight: concurrent callers share one exchange per cache key.
  _renew(k, key) {
    const running = this._inflight.get(k)
    if (running) return running
    const p = this._exchangeWithRetry(key)
      .then((entry) => {
        this._cache.set(k, entry)
        return entry
      }, (err) => {
        const cur = this._cache.get(k)
        if (cur) {
          // Keep serving the current credential until it expires; wait before the next try.
          cur.failures += 1
          cur.nextAttemptAt = this._now() + this._backoff(cur.failures, Math.max(this.throttleBackoffMs, this.baseBackoffMs), MAX_REFRESH_COOLDOWN_MS)
        }
        throw err
      })
      .finally(() => { this._inflight.delete(k) })
    this._inflight.set(k, p)
    return p
  }

  _backoff(attempt, base = this.baseBackoffMs, cap = this.maxBackoffMs) {
    const exp = Math.min(cap, base * Math.pow(2, attempt - 1))
    return Math.floor(exp / 2 + this._random() * exp / 2)
  }

  async _exchangeWithRetry(key) {
    let lastErr
    let skewRetried = false
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        return await this._exchangeOnce(key)
      } catch (err) {
        lastErr = err
        if (!err.retryable || attempt === this.maxAttempts) break
        if (err.clockSkew) {
          if (skewRetried) break
          skewRetried = true
          continue // clock already corrected; retry at once
        }
        let wait
        if (err.retryAfterMs !== undefined) wait = Math.min(err.retryAfterMs, this.maxBackoffMs)
        else if (err.reason === 'token_source_throttled') wait = this._backoff(attempt, this.throttleBackoffMs, Math.max(this.maxBackoffMs, this.throttleBackoffMs * 4))
        else wait = this._backoff(attempt)
        await this._sleep(wait)
      }
    }
    throw lastErr
  }

  async _exchangeOnce(key) {
    // A fresh assertion per attempt: the exchange refuses a reused assertion jti.
    // The key thumbprint lets a source bind the assertion to this pod key (AWS request tag).
    let assertion
    try {
      assertion = await this._tokenSource({ jkt: key.thumbprint })
    } catch (e) {
      throw tokenSourceFailure(e)
    }
    const digest = this._checkAssertionFresh(assertion)
    const form = new URLSearchParams()
    form.set('grant_type', 'client_credentials')
    form.set('client_id', this.clientId)
    form.set('client_assertion_type', CLIENT_ASSERTION_TYPE)
    form.set('client_assertion', assertion)
    form.set('mode', this.mode)
    if (this.scopes.length) form.set('scope', this.scopes.join(' '))
    if (this.accountId) form.set('account_id', this.accountId)

    const proof = createProof({ key, method: 'POST', url: this.exchangeUrl, iat: this.nowSeconds() })
    const sentAt = this._now()
    let res
    try {
      res = await this._http.post(this.exchangeUrl, form.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', DPoP: proof, Accept: 'application/json' },
        maxRedirects: 0
      })
    } catch (e) {
      throw this._exchangeError(e)
    }
    this._markAssertionUsed(digest) // a 2xx means the exchange recorded it
    return this._parseResponse(res, key, sentAt)
  }

  // The exchange records a platform assertion as used once it issues a token
  // (EXCH_ASSERTION_REPLAY afterwards), so an assertion that already got a
  // token is never sent again. Only SHA-256 digests are kept.
  _checkAssertionFresh(assertion) {
    const digest = crypto.createHash('sha256').update(String(assertion)).digest('base64url')
    if (this._usedAssertions.includes(digest)) {
      throw new KeylessError('token source returned an assertion that was already exchanged', {
        status: 500, code: 'KEYLESS_TOKEN_SOURCE', reason: 'assertion_reused', source: 'token_source'
      })
    }
    return digest
  }

  _markAssertionUsed(digest) {
    this._usedAssertions.push(digest)
    if (this._usedAssertions.length > USED_ASSERTIONS_KEPT) this._usedAssertions.shift()
  }

  // auth-service KeylessTokenController: {error, error_description} with 400 / 401 / 503.
  _exchangeError(e) {
    if (!e || !e.response) {
      return new KeylessError('token exchange failed: network error', {
        status: 503, code: 'KEYLESS_EXCHANGE_UNAVAILABLE', reason: 'network_error', retryable: true
      })
    }
    const status = e.response.status
    const body = e.response.data && typeof e.response.data === 'object' ? e.response.data : {}
    const oauthError = typeof body.error === 'string' ? body.error : 'exchange_error'
    const description = typeof body.error_description === 'string' ? body.error_description : undefined
    const err = new KeylessError(`token exchange failed: ${status} ${oauthError}`, {
      status, code: oauthError, reason: oauthError, description, rzpCode: body.rzp_code,
      // temporarily_unavailable (503) and any other 5xx / 429: retry later with a fresh assertion
      retryable: status === 429 || status >= 500
    })
    if (status === 429) {
      const ra = Number(e.response.headers && e.response.headers['retry-after'])
      if (Number.isFinite(ra) && ra >= 0) err.retryAfterMs = ra * 1000
    }
    // A stale proof is the one 400 worth retrying, after taking the server's clock.
    if (status === 400 && oauthError === 'invalid_dpop_proof' &&
        this.adjustClock(e.response.headers && e.response.headers.date)) {
      err.retryable = true
      err.clockSkew = true
    }
    return err
  }

  _parseResponse(res, key, sentAt) {
    const b = res && res.data && typeof res.data === 'object' ? res.data : null
    const bad = (why) => new KeylessError(`token exchange returned an unusable credential: ${why}`, {
      status: 502, code: 'KEYLESS_BAD_CREDENTIAL', reason: 'bad_credential'
    })
    if (!b || typeof b.access_token !== 'string' || !b.access_token) throw bad('no access_token')
    if (String(b.token_type).toLowerCase() !== 'dpop') throw bad('token_type is not DPoP')
    const lifetimeS = Number(b.expires_in)
    if (!Number.isFinite(lifetimeS) || lifetimeS <= 0) throw bad('no expires_in')

    // Never accept a credential for a different merchant than asked for.
    if (this.accountId && b.razorpay_account_id && b.razorpay_account_id !== this.accountId) {
      throw bad('razorpay_account_id does not match account_id')
    }
    const claims = decodeJwtPayload(b.access_token)
    if (claims) {
      if (claims.cnf && claims.cnf.jkt && claims.cnf.jkt !== key.thumbprint) throw bad('cnf.jkt is not this sender key')
      if (claims.client_id && claims.client_id !== this.clientId) throw bad('client_id does not match')
      if (claims.mode && claims.mode !== this.mode) throw bad('mode does not match')
      if (this.accountId && claims.merchant_id && claims.merchant_id !== this.accountId.replace(/^acc_/, '')) {
        throw bad('merchant_id does not match account_id')
      }
    }

    const lifetimeMs = lifetimeS * 1000
    const margin = Math.min(10000, lifetimeMs / 10)
    return {
      accessToken: b.access_token,
      key,
      scope: b.scope,
      accountId: b.razorpay_account_id || this.accountId,
      obtainedAt: sentAt,
      expiresAt: sentAt + lifetimeMs - margin,
      renewAt: sentAt + lifetimeMs * RENEW_FRACTION - this._random() * RENEW_JITTER * lifetimeMs,
      nextAttemptAt: 0,
      failures: 0
    }
  }
}

module.exports = {
  CredentialProvider,
  KeylessError,
  tokenSourceFailure,
  DEFAULT_EXCHANGE_URL,
  CLIENT_ASSERTION_TYPE,
  normaliseScopes
}
