## payment verification

```js
var {
  validatePaymentVerification,
  validateWebhookSignature,
} = require("./dist/utils/razorpay-utils");
```

### Verify payment verification

```js
validatePaymentVerification(
  { order_id: razorpayOrderId, payment_id: razorpayPaymentId },
  signature,
  secret,
);
```

**Parameters:**

| Name        | Type   | Description                                                             |
| ----------- | ------ | ----------------------------------------------------------------------- |
| orderId\*   | string | The id of the order to be fetched                                       |
| paymentId\* | string | The id of the payment to be fetched                                     |
| signature\* | string | Signature returned by the Checkout. This is used to verify the payment. |
| secret\*    | string | your api secret as secret                                               |

---

### Verify subscription verification

```js
validatePaymentVerification(
  { subscription_id: subscriptionId, payment_id: razorpayPaymentId },
  signature,
  secret,
);
```

**Parameters:**

| Name             | Type   | Description                                                             |
| ---------------- | ------ | ----------------------------------------------------------------------- |
| subscriptionId\* | string | The id of the subscription to be fetched                                |
| paymentId\*      | string | The id of the payment to be fetched                                     |
| signature\*      | string | Signature returned by the Checkout. This is used to verify the payment. |
| secret\*         | string | your api secret as secret                                               |

---

### Verify paymentlink verification

```js
validatePaymentVerification(
  {
    payment_link_id: PaymentlinkId,
    payment_id: PaymentId,
    payment_link_reference_id: PaymentLinkReferenceId,
    payment_link_status: PaymentLinkStatus,
  },
  signature,
  secret,
);
```

**Parameters:**

| Name                             | Type   | Description                                                             |
| -------------------------------- | ------ | ----------------------------------------------------------------------- |
| razorpayPaymentlinkId\*          | string | The id of the paymentlink to be fetched                                 |
| razorpayPaymentId\*              | string | The id of the payment to be fetched                                     |
| razorpayPaymentLinkReferenceId\* | string | A reference number tagged to a Payment Link                             |
| razorpayPaymentLinkStatus\*      | string | Current status of the link                                              |
| signature\*                      | string | Signature returned by the Checkout. This is used to verify the payment. |
| secret\*                         | string | your api secret as secret                                               |

---

### Verify webhook verification

> **Important:** Pass the **raw request body** exactly as received. Do not parse it with `JSON.parse` or re-serialize it with `JSON.stringify` before verifying, because that can change key order, whitespace, number formatting or escaping and the signature will not match.

```js
// Raw webhook request body, exactly as received from Razorpay
var webhookBody =
  '{"entity":"event","account_id":"acc_Hn1ukn2d32Fqww","event":"payment.captured","contains":["payment"],"payload":{"payment":{"entity":{"id":"pay_JRP3Y66cNcf2qF","entity":"payment","amount":2244,"currency":"INR","status":"captured","order_id":"order_JROxH1kSf9IR6d","invoice_id":null,"international":false,"method":"card","amount_refunded":0,"refund_status":null,"captured":true,"description":"#J9iMHZMUTJlod8","card_id":"card_JRP3YBkFQYCmnR","card":{"id":"card_JRP3YBkFQYCmnR","entity":"card","name":"ankit das","last4":"4366","network":"Visa","type":"credit","issuer":"UTIB","international":false,"emi":true,"sub_type":"consumer","token_iin":null},"bank":null,"wallet":null,"vpa":null,"email":"you@example.com","contact":"+917000569565","notes":{"policy_name":"Jeevan Bima"},"fee":45,"tax":0,"error_code":null,"error_description":null,"error_source":null,"error_step":null,"error_reason":null,"acquirer_data":{"auth_code":"548669"},"created_at":1651722469}}},"created_at":1651722476}';

var xRazorpaySignature =
  "55d3c166391ec51285b388f1bb9f0ba9b13dde1bece4484aaac6edd34a01459a";
var webhookSecret = "123456";

validateWebhookSignature(webhookBody, xRazorpaySignature, webhookSecret);
```

**Capturing the raw body in Express:**

```js
const express = require("express");
const app = express();

// Register express.raw on the webhook route BEFORE any global express.json()
app.post("/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const webhookBody = req.body.toString("utf8"); // raw body, not parsed
  const signature = req.headers["x-razorpay-signature"];

  if (
    !validateWebhookSignature(
      webhookBody,
      signature,
      process.env.RAZORPAY_WEBHOOK_SECRET,
    )
  ) {
    return res.status(400).send("Invalid signature");
  }

  const event = JSON.parse(webhookBody); // parse only after verification
  res.status(200).send("OK");
});
```

> If `app.use(express.json())` is registered globally before this route, the body is already parsed and the raw bytes are lost. Register the webhook route first, or skip `express.json()` for it.

**Parameters:**

| Name                 | Type   | Description                                                                                                                                             |
| -------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| webhookBody\*        | string | raw webhook request body (do not parse or re-stringify it)                                                                                              |
| xRazorpaySignature\* | string | The hash signature is calculated using HMAC with SHA256 algorithm; with your webhook secret set as the key and the webhook request body as the message. |
| webhookSecret\*      | string | your webhook secret                                                                                                                                     |

---

**PN: \* indicates mandatory fields**
<br>
<br>
