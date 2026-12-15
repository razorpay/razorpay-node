'use strict'

// Test helpers for keyless auth. No keys or credentials are stored: every key
// pair is generated at run time and tokens are synthetic.

const path = require('path')
const http = require('http')
const { pathToFileURL } = require('url')

const nodeMajor = Number(process.versions.node.split('.')[0])
const describeKeyless = nodeMajor >= 16 ? describe : describe.skip

// Loads the shared reference verifier (ESM) without letting Babel rewrite import().
// eslint-disable-next-line no-new-func
const dynamicImport = new Function('p', 'return import(p)')
let referencePromise
function loadReference() {
  if (!referencePromise) {
    referencePromise = dynamicImport(pathToFileURL(path.join(__dirname, '..', 'fixtures', 'dpop', 'reference.mjs')).href)
  }
  return referencePromise
}

const b64json = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')

// A JWT-shaped temporary credential. The fake API trusts it (it is not what is
// under test); the proof binding to cnf.jkt is.
function fakeAccessToken(claims) {
  return `${b64json({ alg: 'none', typ: 'at+jwt' })}.${b64json(claims)}.sig`
}

function decodePayload(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
}

function dpopHeaders(req) {
  const out = []
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === 'dpop') out.push(req.rawHeaders[i + 1])
  }
  return out.length === 0 ? undefined : out
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(e && e.message) }))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      server.baseUrl = `http://127.0.0.1:${server.address().port}`
      resolve(server)
    })
  })
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, headers))
  res.end(JSON.stringify(body))
}

module.exports = {
  describeKeyless,
  loadReference,
  fakeAccessToken,
  decodePayload,
  dpopHeaders,
  readBody,
  listen,
  sendJson
}
