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

const CLOCK_SKEW_REASON = 'dpop_clock_skew'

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

function clockSkewRejected(response) {
  if (!response || response.status !== 401) return false
  const wwwAuth = response.headers && (response.headers['www-authenticate'] || '')
  let body = response.data
  if (body && typeof body === 'object') {
    try { body = JSON.stringify(body) } catch (e) { body = '' }
  }
  return String(wwwAuth).includes(CLOCK_SKEW_REASON) || String(body || '').includes(CLOCK_SKEW_REASON)
}

function installKeylessSigning(instance, provider) {
  const baseAdapter = axios.getAdapter(instance.defaults.adapter || axios.defaults.adapter)

  async function send(config, bodyBuffer, url, parsed) {
    const cred = await provider.getCredential()
    const proof = createProof({
      key: cred.key,
      method: config.method,
      url: normaliseHtu(parsed.protocol.replace(/:$/, ''), parsed.host, parsed.pathname) + parsed.search,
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
      return await send(config, bodyBuffer, url, parsed)
    } catch (err) {
      // Edge rejects a stale proof before doing anything, so one retry with the
      // server's clock is safe for every method. Nothing else is retried here.
      if (err && clockSkewRejected(err.response) &&
          provider.adjustClock(err.response.headers && err.response.headers.date)) {
        return send(config, bodyBuffer, url, parsed)
      }
      throw err
    }
  }
  return instance
}

module.exports = { installKeylessSigning, finalBody, clockSkewRejected, CLOCK_SKEW_REASON }
