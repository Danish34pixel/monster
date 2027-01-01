// The Razorpay client. The SDK itself waits without limit, so one stalled
// connection would hold a payment request open for good. A timed-out call is
// handled like any other network failure: the outcome is unknown, and Razorpay
// is asked again before anything is repeated.
const Razorpay = require("razorpay");

const TIMEOUT_MS = 30000;

function createRazorpay(timeout = TIMEOUT_MS) {
  const client = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
  if (client.api && client.api.rq) client.api.rq.defaults.timeout = timeout;
  return client;
}

module.exports = { createRazorpay };
