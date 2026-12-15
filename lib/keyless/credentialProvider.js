'use strict'

// Exchanges a workload assertion for a DPoP-bound temporary credential at
// POST /v3/token, caches it, and renews it at about two-thirds of its lifetime.

const axios = require('axios').default
const SenderKey = require('./senderKey')
const { createProof } = require('./dpop')

const DEFAULT_EXCHANGE_URL = 'https://auth.razorpay.com/v3/token'
const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
const MODES = ['test', 'live']
const RENEW_FRACTION = 2 / 3
const RENEW_JITTER = 0.05 // up to 5% of the lifetime earlier
const MAX_SCOPES = 20
const DAY_MS = 24 * 60 * 60 * 1000

class KeylessError extends Error {
  constructor(message, { code = 'KEYLESS_ERROR', statusCode = 401, rzpCode, retryable = false } = {}) {
    super(message)
    this.name = 'KeylessError'
    this.code = code
    this.statusCode = statusCode
    this.rzpCode = rzpCode
    this.retryable = retryable
    // Same shape as an axios error, so the SDK's normalizeError maps it to
    // { statusCode, error: { code, description } } like any API error.
    Object.defineProperty(this, 'response', {
      enumerable: false,
      value: { status: statusCode, data: { error: { code, description: message, rzp_code: rzpCode } } }
    })
  }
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
    this.algorithm = opts.algorithm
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

    this.clockOffsetMs = 0
    this._key = null
    this._keyBornAt = 0
    this._cache = new Map()
    this._inflight = new Map()
  }

  // Server-corrected time for proof iat.
  nowSeconds() {
    return Math.floor((this._now() + this.clockOffsetMs) / 1000)
  }

  // Sets the offset from a response's Date header. Returns true if it moved.
  adjustClock(dateHeader) {
    const server = parseDateHeader(dateHeader)
    if (server === null) return false
    const offset = server - this._now()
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
          cur.failures += 1
          cur.nextAttemptAt = this._now() + this._backoff(cur.failures)
        }
        throw err
      })
      .finally(() => { this._inflight.delete(k) })
    this._inflight.set(k, p)
    return p
  }

  _backoff(attempt) {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, attempt - 1))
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
        const wait = err.retryAfterMs !== undefined
          ? Math.min(err.retryAfterMs, this.maxBackoffMs)
          : this._backoff(attempt)
        await this._sleep(wait)
      }
    }
    throw lastErr
  }

  async _exchangeOnce(key) {
    // A fresh assertion per attempt: the exchange refuses a reused assertion jti.
    // The key thumbprint lets a source bind the assertion to this pod key (AWS request tag).
    const assertion = await this._tokenSource({ jkt: key.thumbprint })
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
    return this._parseResponse(res, key, sentAt)
  }

  _exchangeError(e) {
    if (!e || !e.response) {
      return new KeylessError('token exchange failed: network error', {
        code: 'KEYLESS_EXCHANGE_UNAVAILABLE', statusCode: 503, retryable: true
      })
    }
    const status = e.response.status
    const body = e.response.data && typeof e.response.data === 'object' ? e.response.data : {}
    const oauthError = typeof body.error === 'string' ? body.error : 'exchange_error'
    const err = new KeylessError(`token exchange failed: ${status} ${oauthError}`, {
      code: oauthError, statusCode: status, rzpCode: body.rzp_code,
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
      code: 'KEYLESS_BAD_CREDENTIAL', statusCode: 502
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
  DEFAULT_EXCHANGE_URL,
  CLIENT_ASSERTION_TYPE,
  normaliseScopes
}
