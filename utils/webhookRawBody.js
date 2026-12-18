// `verify` callback for the global express.json() parser.
//
// Razorpay signs the exact bytes it sends, so the webhook needs the original
// body. Because express.json() runs before the payment router, it consumes the
// stream first (and express.raw() in the router then does nothing). Capturing
// the buffer here keeps the raw bytes available as req.rawBody.
const WEBHOOK_PATH = "/api/payment/webhook";

function captureWebhookRawBody(req, res, buf) {
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  if (path === WEBHOOK_PATH) {
    req.rawBody = Buffer.from(buf);
  }
}

module.exports = { captureWebhookRawBody, WEBHOOK_PATH };
