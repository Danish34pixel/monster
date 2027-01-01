// Runs the real application (app.js) on a loopback port with a test
// environment. server.js, which loads .env and connects, is never loaded.
const path = require("node:path");

const APP = path.resolve(__dirname, "..", "..", process.env.APP_UNDER_TEST || "app.js");
const BASE_ENV = {
  JWT_SECRET: "t".repeat(40),
  JWT_REFRESH_SECRET: "r".repeat(40),
  FRONTEND_URL: "https://app.example.test",
  RAZORPAY_WEBHOOK_SECRET: "dummy_webhook_secret_for_tests",
};
const CONTROLLED = ["NODE_ENV", "DEBUG_TOKEN", "DEBUG_API", "ENFORCE_HTTPS", "FRONTEND_URLS", "ALLOW_LOCAL_ORIGINS"];

async function startApp(env = {}) {
  for (const key of CONTROLLED) delete process.env[key];
  Object.assign(process.env, BASE_ENV, env);
  delete require.cache[APP];
  const app = require(APP);
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const root = `http://127.0.0.1:${server.address().port}`;
  return {
    // HTTPS is terminated by the proxy, so requests arrive with this header.
    async request(url, { method = "GET", headers = {}, body, https = true } = {}) {
      const res = await fetch(root + url, {
        method,
        headers: { ...(https ? { "X-Forwarded-Proto": "https" } : {}), ...headers },
        body,
      });
      const text = await res.text();
      let parsed = text;
      try { parsed = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, body: parsed };
    },
    close() { server.closeAllConnections(); server.close(); },
  };
}

module.exports = { startApp };
