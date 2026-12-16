const crypto = require("crypto");

function getDateInSecs(date) {
  return (+new Date(date))/1000
}

function normalizeDate(date) {
  return isNumber(date)? date : getDateInSecs(date)
}

function isNumber(num) {
  return !isNaN(Number(num))
}

function isNonNullObject(input) {
  return !!input &&
         typeof input === "object" &&
         !Array.isArray(input);
}

function normalizeBoolean(bool) {
  if (bool === undefined) {
    return bool
  }

  return bool ? 1 : 0
}

function isDefined (value) {

  return typeof value !== "undefined";
}

function normalizeNotes(notes = {}) {
  let normalizedNotes = {}
  for (let key in notes) {
    normalizedNotes[`notes[${key}]`] = notes[key]
  }
  return normalizedNotes
}

function prettify (val) {

  /*
   * given an object , returns prettified string
   *
   * @param {Object} val
   * @return {String}
   */

  return JSON.stringify(val, null, 2);
}

function getTestError (summary, expectedVal, gotVal) {

  /*
   * @param {String} summary
   * @param {*} expectedVal
   * @param {*} gotVal
   *
   * @return {Error}
   */

  return new Error(
    `\n${summary}\n`+
    `Expected(${typeof expectedVal})\n${prettify(expectedVal)}\n\n`+
    `Got(${typeof gotVal})\n${prettify(gotVal)}`
  );
}

function validateWebhookSignature (body, signature, secret) {

  /*
   * Verifies webhook signature
   *
   * @param {String} summary
   * @param {String} signature
   * @param {String} secret
   *
   * @return {Boolean}
   */

  if (!isDefined(body)      ||
      !isDefined(signature) ||
      !isDefined(secret)      ) {
  
    throw Error(
      "Invalid Parameters: Please give request body," +
      "signature sent in X-Razorpay-Signature header and " +
      "webhook secret from dashboard as parameters"
    );
  }

  // Fail closed on an empty secret. An empty HMAC key is effectively public,
  // so verification would pass for an attacker-forged signature. A missing or
  // blank secret means the webhook cannot be verified and must be rejected,
  // never treated as valid. We check emptiness rather than type so that a
  // Buffer/KeyObject secret (also accepted by crypto.createHmac) keeps working.
  if (secret === undefined || secret === null || secret.length === 0) {

    throw Error(
      "Invalid Parameters: webhook secret is required and must not be empty. " +
      "Set the webhook secret from the Razorpay Dashboard."
    );
  }

  body = body.toString();

  var expectedSignature = crypto.createHmac('sha256', secret)
                                .update(body)
                                .digest('hex');

  // Constant-time comparison so a timing side-channel cannot be used to recover
  // the expected signature. timingSafeEqual needs equal-length buffers, so a
  // length mismatch is simply an invalid signature.
  var expectedBuffer = Buffer.from(expectedSignature, "utf8");
  var providedBuffer = Buffer.from(String(signature), "utf8");

  if (expectedBuffer.length !== providedBuffer.length) {

    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

function bindSignatureField(name, value, optional = false) {

  /*
   * Ensures a field used to build the signed payload is a primitive value that
   * does not contain the '|' field delimiter, so each field is bound to a fixed
   * payload position and cannot be shifted or spoofed.
   *
   * Required fields (optional = false) must be present. Optional fields
   * (optional = true, e.g. payment_link_reference_id) may be absent and are
   * normalised to an empty string so the payload stays positional, but a '|'
   * inside them is still rejected.
   */

  if (value === undefined || value === null || value === "") {

    if (optional === true) {

      return "";
    }

    throw new Error(name + " is required for payment verification");
  }

  if (typeof value !== "string" && typeof value !== "number") {

    throw new Error(name + " must be a string or a number");
  }

  var stringValue = String(value);

  if (stringValue.indexOf("|") !== -1) {

    throw new Error(name + " must not contain the '|' delimiter");
  }

  return stringValue;
}

function validatePaymentVerification(params={}, signature, secret){

  /*
   * Payment verfication
   *
   * @param {Object} params
   * @param {String} signature
   * @param {String} secret
   * @return {Boolean}
   */

    let paymentId = params.payment_id;

    if (!secret) {

      throw new Error("secret is mandatory");
    }

    if(isDefined(params.order_id)===true){

      var payload = bindSignatureField("order_id", params.order_id) + '|' +
                    bindSignatureField("payment_id", paymentId);

    }else if(isDefined(params.subscription_id)===true){

      var payload = bindSignatureField("payment_id", paymentId) + '|' +
                    bindSignatureField("subscription_id", params.subscription_id);

    }else if(isDefined(params.payment_link_id) === true){

      var payload = bindSignatureField("payment_link_id", params.payment_link_id) + '|' +
                    bindSignatureField("payment_link_reference_id", params.payment_link_reference_id, true) + '|' +
                    bindSignatureField("payment_link_status", params.payment_link_status, true) + '|' +
                    bindSignatureField("payment_id", paymentId);

    }else{
      throw new Error('Either order_id or subscription_id is mandatory');
    }
  return validateWebhookSignature(payload,signature,secret);
};

function generateOnboardingSignature(params={}, secret){
  let jsonStr = JSON.stringify(params);
  return encrypt(jsonStr, secret);
}

function encrypt(dataToEncrypt, secret) {
  try {
    const keyBytes = Buffer.from(secret.slice(0, 16), 'utf8');

    // Generate a fresh random 12-byte nonce per call (fixes AES-GCM nonce reuse).
    // A static IV derived from the key allows keystream recovery and tag forgery
    // (NIST SP 800-38D §8.3 Forbidden Attack) using only two captured ciphertexts.
    const iv = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv('aes-128-gcm', keyBytes, iv);

    let encryptedData = cipher.update(dataToEncrypt, 'utf8');
    encryptedData = Buffer.concat([encryptedData, cipher.final()]);

    const authTag = cipher.getAuthTag();

    // Output format: iv (12 bytes) || ciphertext || tag (16 bytes), hex-encoded.
    // Receiver must read the first 24 hex chars as the IV before decrypting.
    return Buffer.concat([iv, encryptedData, authTag]).toString('hex');
  } catch (err) {
    throw new Error(`Encryption failed: ${err.message}`);
  }
}

function isValidUrl(url) {
  try {
    new URL(url);
    return true;
  } catch (error) {
    return false;
  }
}

module.exports = {
  normalizeNotes,
  normalizeDate,
  normalizeBoolean,
  isNumber,
  getDateInSecs,
  prettify,
  isDefined,
  isNonNullObject,
  getTestError,
  validateWebhookSignature,
  validatePaymentVerification,
  isValidUrl,
  generateOnboardingSignature
}
