'use strict'

// Razorpay DPoP proof profile (RFC 9449 + RFC 7638, with rzp_bh / rzp_qh).
// Mirrors spec/dpop/reference.mjs; the shared vectors in test/fixtures/dpop pin
// every byte of the output.

const crypto = require('crypto')

// [profile decision] constants, one place each.
const TYP = 'dpop+jwt'
// RS256 is the only proof algorithm (decision D4): every verifier refuses any other alg.
const ALLOWED_ALGS = ['RS256']
const DEFAULT_ALG = 'RS256'
const JTI_BYTES = 16

function b64url(data) {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
  return buf.toString('base64url')
}

// base64url(SHA-256(bytes)) without padding. Strings are hashed as UTF-8.
function hashB64url(data) {
  return crypto.createHash('sha256').update(data == null ? '' : data).digest('base64url')
}

// RFC 7638: required members in lexicographic order, no whitespace.
function thumbprintInput(jwk) {
  if (jwk && jwk.kty === 'EC') {
    for (const m of ['crv', 'x', 'y']) {
      if (typeof jwk[m] !== 'string') throw new Error(`EC JWK missing ${m}`)
    }
    return JSON.stringify({ crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y })
  }
  if (jwk && jwk.kty === 'RSA') {
    for (const m of ['e', 'n']) {
      if (typeof jwk[m] !== 'string') throw new Error(`RSA JWK missing ${m}`)
    }
    return JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n })
  }
  throw new Error('unsupported kty')
}

function jwkThumbprint(jwk) {
  return hashB64url(thumbprintInput(jwk))
}

// Canonical public JWK for the proof header: thumbprint members only.
function publicJwkFor(jwk) {
  return JSON.parse(thumbprintInput(jwk))
}

// Splits an absolute URL into raw parts without decoding or re-encoding.
// query is null when there is no "?", "" when "?" is followed by nothing.
function splitUrl(url) {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#[\s\S]*)?$/.exec(url)
  if (!m) throw new Error('not an absolute URL')
  return { scheme: m[1], host: m[2], path: m[3], query: m[4] === undefined ? null : m[4] }
}

// scheme (lower case) + "://" + host (lower case, default port dropped) + path as sent.
function normaliseHtu(scheme, host, path) {
  const s = scheme.toLowerCase()
  let h = host.toLowerCase()
  const defaultPort = s === 'https' ? ':443' : s === 'http' ? ':80' : null
  if (defaultPort && h.endsWith(defaultPort)) h = h.slice(0, -defaultPort.length)
  let p = path.split(/[?#]/, 1)[0]
  if (p === '') p = '/'
  return `${s}://${h}${p}`
}

function htuFromUrl(url) {
  const { scheme, host, path } = splitUrl(url)
  return normaliseHtu(scheme, host, path)
}

function rawQuery(url) {
  const q = splitUrl(url).query
  return q === null ? '' : q
}

// Fixed key order: header typ, alg, jwk.
function proofHeader(alg, jwk) {
  return { typ: TYP, alg, jwk: publicJwkFor(jwk) }
}

// Fixed key order: htm, htu, iat, jti, ath, rzp_bh, rzp_qh. Absent claims omitted.
function proofClaims({ htm, htu, iat, jti, ath, rzp_bh, rzp_qh }) {
  const c = { htm, htu, iat, jti }
  if (ath !== undefined) c.ath = ath
  if (rzp_bh !== undefined) c.rzp_bh = rzp_bh
  if (rzp_qh !== undefined) c.rzp_qh = rzp_qh
  return c
}

function signingInput(header, claims) {
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`
}

function newJti() {
  return crypto.randomBytes(JTI_BYTES).toString('base64url')
}

function bodyBytes(body) {
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  return Buffer.from(body)
}

/**
 * Builds a proof JWS.
 *  key        SenderKey
 *  method     HTTP method
 *  url        absolute URL exactly as sent (query and fragment are cut from htu)
 *  iat        Unix seconds (already clock-corrected)
 *  accessToken  present => resource request: ath is added
 *  contentHashes  resource requests only: also add rzp_bh / rzp_qh (off by default, slice decision D2)
 *  body       raw body bytes as sent (string or Buffer)
 */
function createProof({ key, method, url, iat, jti, accessToken, body, contentHashes = false }) {
  const claims = {
    htm: String(method).toUpperCase(),
    htu: htuFromUrl(url),
    iat,
    jti: jti || newJti()
  }
  if (accessToken !== undefined && accessToken !== null) {
    claims.ath = hashB64url(Buffer.from(accessToken, 'ascii'))
  }
  if (claims.ath !== undefined && contentHashes) {
    claims.rzp_bh = hashB64url(bodyBytes(body))
    claims.rzp_qh = hashB64url(rawQuery(url))
  }
  const input = signingInput(proofHeader(key.alg, key.publicJwk), proofClaims(claims))
  return `${input}.${b64url(key.sign(input))}`
}

module.exports = {
  TYP,
  ALLOWED_ALGS,
  DEFAULT_ALG,
  b64url,
  hashB64url,
  thumbprintInput,
  jwkThumbprint,
  publicJwkFor,
  splitUrl,
  normaliseHtu,
  htuFromUrl,
  rawQuery,
  proofHeader,
  proofClaims,
  signingInput,
  newJti,
  bodyBytes,
  createProof
}
