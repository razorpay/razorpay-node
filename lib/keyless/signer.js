'use strict'

// Signs every API request with the temporary credential and a fresh DPoP proof.
//
// It wraps the axios adapter rather than using an interceptor: the adapter runs
// after transformRequest, so the proof covers the body bytes actually sent.
// The final URL (base URL + path + serialised params) is fixed here and handed
// to the adapter as-is, so htu and rzp_qh match the request line exactly.

const axios = require('axios').default
const { Writable } = require('stream')
const { createProof, normaliseHtu } = require('./dpop')
const { KeylessError } = require('./credentialProvider')

const CLOCK_SKEW_REASON = 'dpop_clock_skew'

// Edge (jwt-x dpop/access.lua) builds htu from "https" (the scheme callers
// use, not the hop to Kong), the Host header and the raw request path. Node
// sends Host as the URL host without the scheme's default port, which is what
// WHATWG URL#host holds; normaliseHtu then drops ":443" as Edge does.
const EDGE_HTU_SCHEME = 'https'

function apiHtu(parsed) {
  return normaliseHtu(EDGE_HTU_SCHEME, parsed.host, parsed.pathname)
}

// Reasons of Edge's DPoP refusals (jwt-x dpop/constants.lua, response.lua).
const EDGE_401_REASONS = new Set([
  'dpop_malformed', 'dpop_invalid_signature', 'dpop_htm_htu_mismatch', CLOCK_SKEW_REASON,
  'dpop_binding_mismatch', 'dpop_content_mismatch', 'dpop_replay',
  'identity_suspended', 'ip_not_allowed', 'dpop_required'
])
const EDGE_403_REASONS = new Set(['scope_not_allowed'])

function isStream(data) {
  return data && typeof data === 'object' && typeof data.pipe === 'function'
}

function collectStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const sink = new Writable({
      write(chunk, enc, cb) { chunks.push(Buffer.from(chunk, enc)); cb() }
    })
    sink.on('finish', () => resolve(Buffer.concat(chunks)))
    sink.on('error', reject)
    if (typeof stream.on === 'function') stream.on('error', reject)
    if (typeof stream.resume === 'function') stream.resume()
    stream.pipe(sink)
  })
}

// Returns the exact body bytes the adapter will write, replacing streaming
// bodies with a buffer so what is hashed is what is sent.
async function finalBody(config) {
  const data = config.data
  if (data === undefined || data === null) return Buffer.alloc(0)
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (typeof data.getHeaders === 'function' && isStream(data)) {
    // form-data package (axios's FormData class on Node): take its boundary header.
    config.headers.set(data.getHeaders())
    return collectStream(data)
  }
  if (typeof FormData !== 'undefined' && data instanceof FormData && typeof Response !== 'undefined') {
    const r = new Response(data)
    config.headers.set('Content-Type', r.headers.get('content-type'))
    return Buffer.from(await r.arrayBuffer())
  }
  if (isStream(data)) return collectStream(data)
  throw new Error('keyless signing: unsupported request body type')
}

function headerOf(response, name) {
  const h = response && response.headers
  if (!h) return undefined
  const v = typeof h.get === 'function' ? h.get(name) : h[name]
  return v === undefined || v === null ? undefined : String(v)
}

// The error object of a Razorpay error body ({ error: { code, reason, ... } }),
// whether axios parsed it or not.
function errorObject(response) {
  let body = response && response.data
  if (Buffer.isBuffer(body)) body = body.toString('utf8')
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch (e) { return null }
  }
  const err = body && typeof body === 'object' ? body.error : null
  return err && typeof err === 'object' ? err : null
}

// Edge's stale-proof refusal: 401 with error.reason exactly "dpop_clock_skew".
function clockSkewRejected(response) {
  if (!response || response.status !== 401) return false
  const err = errorObject(response)
  return !!err && err.reason === CLOCK_SKEW_REASON
}

// Edge's own refusal of a DPoP request, as a KeylessError; null for anything
// else (API errors keep the usual { statusCode, error } shape).
//  401 dpop_* / identity_suspended / ip_not_allowed / dpop_required
//  403 scope_not_allowed
//  503 SERVER_ERROR with WWW-Authenticate: DPoP (client record or replay store
//      down; a write without Idempotency-Key is refused while the replay store is down)
function edgeError(response) {
  if (!response) return null
  const err = errorObject(response)
  if (!err) return null
  const status = response.status
  const wwwAuth = headerOf(response, 'www-authenticate')
  const reason = typeof err.reason === 'string' ? err.reason : null
  let retryable
  if (status === 401 && EDGE_401_REASONS.has(reason)) {
    retryable = false // a skew retry has already happened when this is dpop_clock_skew
  } else if (status === 403 && EDGE_403_REASONS.has(reason)) {
    retryable = false
  } else if (status === 503 && err.code === 'SERVER_ERROR' && /^DPoP\b/.test(wwwAuth || '')) {
    retryable = true
  } else {
    return null
  }
  const description = typeof err.description === 'string' ? err.description : ''
  const e = new KeylessError(`keyless request refused: ${status} ${reason || err.code}`, {
    status, code: err.code, reason, description, retryable, source: 'edge', error: err
  })
  if (wwwAuth !== undefined) e.wwwAuthenticate = wwwAuth
  return e
}

function installKeylessSigning(instance, provider) {
  const baseAdapter = axios.getAdapter(instance.defaults.adapter || axios.defaults.adapter)

  async function send(config, bodyBuffer, url, parsed) {
    const cred = await provider.getCredential()
    const proof = createProof({
      key: cred.key,
      method: config.method,
      url: apiHtu(parsed) + parsed.search,
      iat: provider.nowSeconds(),
      accessToken: cred.accessToken,
      body: bodyBuffer,
      contentHashes: provider.contentHashes
    })
    const headers = config.headers.constructor.from(config.headers)
    headers.delete('Authorization')
    headers.set('Authorization', `DPoP ${cred.accessToken}`)
    headers.set('DPoP', proof)
    return baseAdapter(Object.assign({}, config, {
      url,
      baseURL: undefined,
      params: undefined,
      auth: undefined,
      maxRedirects: 0, // a redirect would carry the credential to a URL the proof does not name
      data: config.data === undefined || config.data === null ? config.data : bodyBuffer,
      headers
    }))
  }

  instance.defaults.adapter = async function keylessAdapter(config) {
    // The same computation the http adapter does: new URL(full) then pathname + search.
    const parsed = new URL(instance.getUri(config))
    const url = parsed.href.replace(/#.*$/, '')
    const bodyBuffer = await finalBody(config)
    try {
      try {
        return await send(config, bodyBuffer, url, parsed)
      } catch (err) {
        // Edge rejects a stale proof before doing anything, so one retry with the
        // server's clock is safe for every method. Nothing else is retried here.
        if (err && clockSkewRejected(err.response) &&
            provider.adjustClock(headerOf(err.response, 'date'))) {
          return await send(config, bodyBuffer, url, parsed)
        }
        throw err
      }
    } catch (err) {
      const typed = err && !(err instanceof KeylessError) ? edgeError(err.response) : null
      throw typed || err
    }
  }
  return instance
}

module.exports = {
  installKeylessSigning, finalBody, clockSkewRejected, edgeError, apiHtu, CLOCK_SKEW_REASON, EDGE_HTU_SCHEME
}
