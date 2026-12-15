'use strict'

// Shared DPoP vectors (test/fixtures/dpop, copied from spec/dpop; see SOURCE.txt).
// Deterministic outputs must match expected.json byte for byte, and every
// verdict case must give the expected result when the proof is built and
// signed by the SDK and checked by the reference verifier.

const crypto = require('crypto')
const { assert } = require('chai')
const D = require('../../lib/keyless/dpop')
const SenderKey = require('../../lib/keyless/senderKey')
const inputs = require('../fixtures/dpop/inputs.json')
const expected = require('../fixtures/dpop/expected.json')
const { describeKeyless, loadReference } = require('./helpers')

describeKeyless('Keyless: shared DPoP vectors', () => {
  describe('deterministic vectors', () => {
    it('thumbprint', () => {
      inputs.thumbprint.forEach((c, i) => {
        assert.deepEqual(
          { name: c.name, thumbprint_input: D.thumbprintInput(c.jwk), jkt: D.jwkThumbprint(c.jwk) },
          expected.thumbprint[i])
        if (c.known_jkt) assert.equal(D.jwkThumbprint(c.jwk), c.known_jkt, c.name)
      })
      assert.equal(inputs.thumbprint.length, expected.thumbprint.length)
    })

    it('ath', () => {
      inputs.ath.forEach((c, i) => {
        const ath = D.hashB64url(Buffer.from(c.access_token, 'ascii'))
        assert.deepEqual({ name: c.name, ath }, expected.ath[i])
        if (c.known_ath) assert.equal(ath, c.known_ath)
      })
    })

    it('body_hash', () => {
      inputs.body_hash.forEach((c, i) => {
        const body = c.body_hex !== undefined ? Buffer.from(c.body_hex, 'hex') : c.body
        const rzp_bh = D.hashB64url(D.bodyBytes(body))
        assert.deepEqual({ name: c.name, rzp_bh }, expected.body_hash[i])
        if (c.known_rzp_bh) assert.equal(rzp_bh, c.known_rzp_bh)
      })
    })

    it('query_hash', () => {
      inputs.query_hash.forEach((c, i) => {
        assert.deepEqual({ name: c.name, rzp_qh: D.hashB64url(c.query) }, expected.query_hash[i])
      })
    })

    it('htu', () => {
      inputs.htu.forEach((c, i) => {
        const q = D.rawQuery(c.url)
        assert.deepEqual({ name: c.name, htu: D.htuFromUrl(c.url), raw_query: q, rzp_qh: D.hashB64url(q) }, expected.htu[i])
      })
    })

    it('htu_parts', () => {
      inputs.htu_parts.forEach((c, i) => {
        assert.deepEqual({ name: c.name, htu: D.normaliseHtu(c.scheme, c.host, c.path) }, expected.htu_parts[i])
      })
    })

    it('signing_input (fixed member order)', () => {
      inputs.signing_input.forEach((c, i) => {
        const header = D.proofHeader(c.alg, c.jwk)
        const claims = D.proofClaims(c.claims)
        const si = D.signingInput(header, claims)
        const [h, p] = si.split('.')
        assert.deepEqual({
          name: c.name,
          header_json: JSON.stringify(header),
          payload_json: JSON.stringify(claims),
          header_b64: h,
          payload_b64: p,
          signing_input: si
        }, expected.signing_input[i])
      })
    })
  })

  describe('verdict cases (SDK signs, reference verifies)', () => {
    let R
    const V = inputs.verdict
    const keys = {}

    before(async function () {
      this.timeout(20000)
      R = await loadReference()
      // ES256 is not an SDK algorithm (D4): these test-only keys sign the proofs every verifier must refuse
      keys.ES256 = [es256TestKey(), es256TestKey()]
      keys.RS256 = [new SenderKey({ alg: 'RS256' }), new SenderKey({ alg: 'RS256' })]
    })

    const resolveRequest = (r) => JSON.parse(JSON.stringify(r === 'post' ? V.post_request : r || V.default_request))
    const applyOverrides = (obj, over = {}) => {
      for (const [k, v] of Object.entries(over)) { if (v === null) delete obj[k]; else obj[k] = v }
      return obj
    }

    // Test-only ES256 signer with the SenderKey shape (the SDK itself signs RS256 only).
    function es256TestKey() {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
      const publicJwk = D.publicJwkFor(publicKey.export({ format: 'jwk' }))
      return {
        alg: 'ES256',
        publicJwk,
        thumbprint: D.jwkThumbprint(publicJwk),
        sign: (input) => crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      }
    }

    function rawToDer(raw) {
      const int = (b) => {
        let i = 0
        while (i < b.length - 1 && b[i] === 0) i++
        b = b.subarray(i)
        if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b])
        return Buffer.concat([Buffer.from([0x02, b.length]), b])
      }
      const body = Buffer.concat([int(raw.subarray(0, 32)), int(raw.subarray(32))])
      return Buffer.concat([Buffer.from([0x30, body.length]), body])
    }

    // Port of the runner's makeProof using the SDK's serialisation and signer.
    function makeProof(c, alg, request, iat, jti) {
      const s = c.sign || {}
      const [main, other] = keys[alg]
      const otherKty = keys[alg === 'ES256' ? 'RS256' : 'ES256'][0]
      const resource = c.resource !== false
      const claims = applyOverrides(D.proofClaims({
        htm: request.method,
        htu: D.htuFromUrl(request.url),
        iat,
        jti,
        ath: resource ? D.hashB64url(Buffer.from(V.access_token, 'ascii')) : undefined,
        rzp_bh: resource ? D.hashB64url(request.body || '') : undefined,
        rzp_qh: resource ? D.hashB64url(D.rawQuery(request.url)) : undefined
      }), s.claims)
      const header = D.proofHeader(alg, s.jwk_from_other_kty ? otherKty.publicJwk : main.publicJwk)
      // The SDK never exposes a private key, so this case adds a placeholder `d`:
      // the verifier rejects any private member by presence, not by value.
      if (s.jwk_add_private_d) header.jwk.d = crypto.randomBytes(32).toString('base64url')
      applyOverrides(header, s.header)
      const input = D.signingInput(header, claims)
      let sig
      switch (s.signature) {
        case 'random32': sig = crypto.randomBytes(32); break
        case 'empty': sig = Buffer.alloc(0); break
        default:
          sig = (s.other_key_signs ? other : main).sign(input)
          if (s.signature === 'flip') sig[sig.length - 1] ^= 0x01
          if (s.signature === 'der') sig = rawToDer(sig)
      }
      let jws = `${input}.${D.b64url(sig)}`
      if (c.deliver === 'drop_signature_part') jws = input
      if (c.deliver === 'swap_payload_htm_post') {
        const [h, , sg] = jws.split('.')
        jws = `${h}.${D.b64url(JSON.stringify(Object.assign({}, claims, { htm: 'POST' })))}.${sg}`
      }
      return c.deliver === 'none' ? undefined : c.deliver === 'twice' ? [jws, jws] : jws
    }

    it('every case gives the expected verdict under its algs (RS256; ES256 refused at check 1)', () => {
      let runs = 0
      for (const c of V.cases) {
        for (const alg of c.algs || V.algs) {
          runs++
          const name = `${alg}/${c.name}`
          const [main, other] = keys[alg]
          const signed = resolveRequest(c.request)
          const v = c.verify || {}
          const req = { method: v.method || signed.method, url: v.url || signed.url, body: v.body !== undefined ? v.body : signed.body }
          const resource = c.resource !== false
          const jti = D.newJti()
          const opts = {
            now: V.now,
            seenJtis: new Map(),
            accessToken: resource ? (v.access_token || V.access_token) : undefined,
            cnfJkt: resource ? (v.cnf === 'other' ? other : main).thumbprint : undefined,
            contentHashes: c.content_hashes === undefined ? true : c.content_hashes
          }
          const proof = makeProof(c, alg, signed, V.now + ((c.sign && c.sign.iat_offset) || 0), jti)
          let res = R.verifyProof(req, proof, opts)
          if (c.replay) {
            assert.deepEqual(res, { ok: true }, `${name}/first`)
            let again = proof
            if (c.replay_after_s) {
              opts.now += c.replay_after_s
              if (c.resign_iat) again = makeProof(c, alg, signed, opts.now, jti)
            }
            res = R.verifyProof(req, again, opts)
          }
          assert.deepEqual(res, c.want, name)
        }
      }
      assert.isAbove(runs, 0)
    })

    it('createProof (contentHashes on) is accepted for every valid_* case', () => {
      for (const c of V.cases.filter((x) => x.name.startsWith('valid_'))) {
        for (const alg of ['RS256']) {
          const key = keys[alg][0]
          const request = resolveRequest(c.request)
          const resource = c.resource !== false
          const proof = D.createProof({
            key,
            method: request.method,
            url: request.url,
            iat: V.now + ((c.sign && c.sign.iat_offset) || 0),
            accessToken: resource ? V.access_token : undefined,
            body: request.body,
            contentHashes: true
          })
          const res = R.verifyProof(request, proof, {
            now: V.now,
            seenJtis: new Map(),
            accessToken: resource ? V.access_token : undefined,
            cnfJkt: resource ? key.thumbprint : undefined,
            contentHashes: true
          })
          assert.deepEqual(res, { ok: true }, `${alg}/${c.name}`)
        }
      }
    })

    it('default resource proof (contentHashes off) has ath and no rzp_* claims', () => {
      const proof = D.createProof({ key: keys.RS256[0], method: 'GET', url: 'https://api.razorpay.com/v1/orders?count=1', iat: V.now, accessToken: V.access_token, body: '' })
      const claims = JSON.parse(Buffer.from(proof.split('.')[1], 'base64url').toString())
      assert.deepEqual(Object.keys(claims), ['htm', 'htu', 'iat', 'jti', 'ath'])
      // the reference verifier has the content-hash option off by default (D2): accepted
      const res = R.verifyProof({ method: 'GET', url: 'https://api.razorpay.com/v1/orders?count=1', body: '' }, proof,
        { now: V.now, seenJtis: new Map(), accessToken: V.access_token, cnfJkt: keys.RS256[0].thumbprint })
      assert.deepEqual(res, { ok: true })
      // with the option on, checks 1-5 pass and it stops at check 6
      const on = R.verifyProof({ method: 'GET', url: 'https://api.razorpay.com/v1/orders?count=1', body: '' }, proof,
        { now: V.now, seenJtis: new Map(), accessToken: V.access_token, cnfJkt: keys.RS256[0].thumbprint, contentHashes: true })
      assert.deepEqual(on, { ok: false, check: 6, reason: 'dpop_content_mismatch' })
    })

    it('token request proof has no ath and no content hashes', () => {
      const proof = D.createProof({ key: keys.RS256[0], method: 'POST', url: 'https://auth.razorpay.com/v3/token', iat: V.now })
      const claims = JSON.parse(Buffer.from(proof.split('.')[1], 'base64url').toString())
      assert.deepEqual(Object.keys(claims), ['htm', 'htu', 'iat', 'jti'])
      assert.equal(claims.htu, 'https://auth.razorpay.com/v3/token')
      assert.match(claims.jti, /^[A-Za-z0-9_-]{22}$/)
    })
  })
})
