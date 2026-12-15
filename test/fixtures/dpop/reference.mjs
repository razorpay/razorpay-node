// Reference implementation of spec/dpop-profile.md (Razorpay DPoP proof profile, RFC 9449 + RFC 7638).
// Node standard library only. It holds no keys: callers pass keys generated at test time.
import { createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify, timingSafeEqual } from "node:crypto";

// [profile decision] constants, one place each.
export const ALLOWED_ALGS = ["ES256", "RS256"];
export const TYP = "dpop+jwt";
export const CLOCK_SKEW_S = 60;
export const JTI_TTL_S = 120;
export const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
export const RSA_MIN_BITS = 2048;

export const REASONS = {
  1: "dpop_malformed",
  2: "dpop_invalid_signature",
  3: "dpop_htm_htu_mismatch",
  4: "dpop_clock_skew",
  5: "dpop_binding_mismatch",
  6: "dpop_content_mismatch",
  7: "dpop_replay",
};

// JWK members that only a private (or symmetric) key carries.
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const B64URL_RE = /^[A-Za-z0-9_-]*$/;

// ---------- encodings ----------

export function b64url(data) {
  return Buffer.from(typeof data === "string" ? Buffer.from(data, "utf8") : data).toString("base64url");
}

// base64url(SHA-256(bytes)), no padding. Strings are hashed as their UTF-8 bytes.
export function hashB64url(data) {
  return createHash("sha256").update(data ?? "").digest("base64url");
}

function b64urlDecodeStrict(s) {
  if (typeof s !== "string" || !B64URL_RE.test(s) || s.length % 4 === 1) return null;
  return Buffer.from(s, "base64url");
}

// ---------- RFC 7638 thumbprint ----------

// The required members in lexicographic order (RFC 7638 section 3.2), no whitespace.
export function thumbprintInput(jwk) {
  if (jwk?.kty === "EC") {
    for (const m of ["crv", "x", "y"]) if (typeof jwk[m] !== "string") throw new Error(`EC JWK missing ${m}`);
    return JSON.stringify({ crv: jwk.crv, kty: "EC", x: jwk.x, y: jwk.y });
  }
  if (jwk?.kty === "RSA") {
    for (const m of ["e", "n"]) if (typeof jwk[m] !== "string") throw new Error(`RSA JWK missing ${m}`);
    return JSON.stringify({ e: jwk.e, kty: "RSA", n: jwk.n });
  }
  throw new Error("unsupported kty");
}

export function jwkThumbprint(jwk) {
  return hashB64url(thumbprintInput(jwk));
}

// ---------- htu (profile section 2) ----------

// Splits an absolute URL into raw parts without decoding or re-encoding anything.
// query is null when there is no "?", "" when the "?" is followed by nothing.
export function splitUrl(url) {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/s.exec(url);
  if (!m) throw new Error("not an absolute URL");
  return { scheme: m[1], host: m[2], path: m[3], query: m[4] ?? null };
}

// scheme (lower case) + "://" + host (lower case, default port dropped) + path exactly as sent.
// Anything from the first "?" or "#" in path is dropped. An empty path becomes "/".
export function normaliseHtu(scheme, host, path) {
  const s = scheme.toLowerCase();
  let h = host.toLowerCase();
  const defaultPort = s === "https" ? ":443" : s === "http" ? ":80" : null;
  if (defaultPort && h.endsWith(defaultPort)) h = h.slice(0, -defaultPort.length);
  let p = path.split(/[?#]/, 1)[0];
  if (p === "") p = "/";
  return `${s}://${h}${p}`;
}

export function htuFromUrl(url) {
  const { scheme, host, path } = splitUrl(url);
  return normaliseHtu(scheme, host, path);
}

// Raw query string without the leading "?"; "" when there is none.
export function rawQuery(url) {
  return splitUrl(url).query ?? "";
}

// ---------- building a proof ----------

// Canonical public JWK for the header: the thumbprint members in RFC 7638 order and nothing else.
export function publicJwkFor(jwk) {
  return JSON.parse(thumbprintInput(jwk));
}

// Fixed key order (documented in README): header typ, alg, jwk; claims htm, htu, iat, jti, ath, rzp_bh, rzp_qh.
// Absent optional claims are omitted.
export function proofHeader(alg, publicJwk) {
  return { typ: TYP, alg, jwk: publicJwkFor(publicJwk) };
}

export function proofClaims({ htm, htu, iat, jti, ath, rzp_bh, rzp_qh }) {
  const c = { htm, htu, iat, jti };
  if (ath !== undefined) c.ath = ath;
  if (rzp_bh !== undefined) c.rzp_bh = rzp_bh;
  if (rzp_qh !== undefined) c.rzp_qh = rzp_qh;
  return c;
}

// base64url(header) + "." + base64url(payload), JSON.stringify with no whitespace, key order as given.
export function signingInput(header, claims) {
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
}

// ES256: raw R || S (64 bytes, ieee-p1363). RS256: RSASSA-PKCS1-v1_5 with SHA-256.
export function signBytes(alg, privateKey, input) {
  if (alg === "ES256") return cryptoSign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" });
  if (alg === "RS256") return cryptoSign("sha256", Buffer.from(input), privateKey);
  throw new Error(`alg not allowed: ${alg}`);
}

export function buildProof({ alg, privateKey, publicJwk, htm, htu, iat, jti, ath, rzp_bh, rzp_qh }) {
  const input = signingInput(proofHeader(alg, publicJwk), proofClaims({ htm, htu, iat, jti, ath, rzp_bh, rzp_qh }));
  return `${input}.${b64url(signBytes(alg, privateKey, input))}`;
}

// ---------- verifying (profile section 3) ----------

const fail = (check) => ({ ok: false, check, reason: REASONS[check] });

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function parseJsonObject(bytes) {
  try {
    const v = JSON.parse(bytes.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

// Returns a KeyObject if jwk is a public key that matches alg, else null.
function importJwkFor(alg, jwk) {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) return null;
  if (PRIVATE_MEMBERS.some((m) => m in jwk)) return null;
  if (alg === "ES256") {
    if (jwk.kty !== "EC" || jwk.crv !== "P-256") return null;
    const x = b64urlDecodeStrict(jwk.x), y = b64urlDecodeStrict(jwk.y);
    if (!x || !y || x.length !== 32 || y.length !== 32) return null;
  } else if (alg === "RS256") {
    if (jwk.kty !== "RSA" || jwk.e !== "AQAB") return null;
    const n = b64urlDecodeStrict(jwk.n);
    if (!n || n.length === 0 || n[0] === 0 || n.length * 8 < RSA_MIN_BITS) return null;
  } else return null;
  try {
    return createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, n: jwk.n, e: jwk.e }, format: "jwk" });
  } catch { return null; }
}

const isB64urlOf = (s, len, bytes) => typeof s === "string" && s.length === len && B64URL_RE.test(s) && b64urlDecodeStrict(s)?.length === bytes;

// request: { method, url, body } (body: string or Buffer, "" / undefined when none).
// proofJws: the DPoP header value(s): a string, or an array when the header appeared more than once, or undefined.
// opts: { accessToken?, cnfJkt?, now, seenJtis: Map, clientId? }
//   accessToken present => resource request (checks 5 and 6 apply in full).
//   seenJtis maps `${clientId}|${jti}` -> time seen; clientId defaults to the proof's jkt.
export function verifyProof(request, proofJws, { accessToken, cnfJkt, now, seenJtis, clientId } = {}) {
  // 1. structure
  if (Array.isArray(proofJws)) {
    if (proofJws.length !== 1) return fail(1);
    proofJws = proofJws[0];
  }
  if (typeof proofJws !== "string") return fail(1);
  const parts = proofJws.split(".");
  if (parts.length !== 3 || parts[0] === "" || parts[1] === "") return fail(1);
  const hb = b64urlDecodeStrict(parts[0]), pb = b64urlDecodeStrict(parts[1]), sig = b64urlDecodeStrict(parts[2]);
  if (!hb || !pb || !sig) return fail(1);
  const header = parseJsonObject(hb), claims = parseJsonObject(pb);
  if (!header || !claims) return fail(1);
  if (header.typ !== TYP) return fail(1);
  if (!ALLOWED_ALGS.includes(header.alg)) return fail(1);
  const key = importJwkFor(header.alg, header.jwk);
  if (!key) return fail(1);
  if (typeof claims.htm !== "string" || typeof claims.htu !== "string") return fail(1);
  if (!Number.isSafeInteger(claims.iat)) return fail(1);
  if (!isB64urlOf(claims.jti, 22, 16)) return fail(1);
  for (const c of ["ath", "rzp_bh", "rzp_qh"]) if (c in claims && typeof claims[c] !== "string") return fail(1);

  // 2. signature over the bytes as received
  const input = Buffer.from(`${parts[0]}.${parts[1]}`);
  let sigOk = false;
  try {
    if (header.alg === "ES256") sigOk = sig.length === 64 && cryptoVerify("sha256", input, { key, dsaEncoding: "ieee-p1363" }, sig);
    else sigOk = cryptoVerify("sha256", input, key, sig);
  } catch { sigOk = false; }
  if (!sigOk) return fail(2);

  // 3. htm / htu
  if (claims.htm !== request.method) return fail(3);
  let htu;
  try { htu = htuFromUrl(request.url); } catch { return fail(3); }
  if (claims.htu !== htu) return fail(3);

  // 4. iat window, inclusive
  if (Math.abs(claims.iat - now) > CLOCK_SKEW_S) return fail(4);

  // 5. token binding (resource requests only)
  const jkt = jwkThumbprint(header.jwk);
  const resource = accessToken !== undefined && accessToken !== null;
  if (resource) {
    if (!safeEqual(claims.ath, hashB64url(Buffer.from(accessToken, "ascii")))) return fail(5);
    if (!safeEqual(cnfJkt, jkt)) return fail(5);
  }

  // 6. content hashes: required on resource requests; on a token request checked only if present
  const qh = hashB64url(rawQuery(request.url));
  const bh = hashB64url(request.body ?? "");
  if (resource || "rzp_qh" in claims) if (!safeEqual(claims.rzp_qh, qh)) return fail(6);
  if (resource || "rzp_bh" in claims) if (!safeEqual(claims.rzp_bh, bh)) return fail(6);

  // 7. replay (writes only); record only after every check passed
  if (WRITE_METHODS.includes(request.method)) {
    const k = `${clientId ?? jkt}|${claims.jti}`;
    for (const [kk, t] of seenJtis) if (now - t > JTI_TTL_S) seenJtis.delete(kk);
    if (seenJtis.has(k)) return fail(7);
    seenJtis.set(k, now);
  }
  return { ok: true };
}
