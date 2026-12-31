// Addresses that go into emails. A link to localhost is only ever used in
// development and tests; anywhere else a missing setting means "no link".
const LOCAL_URL =
  /^https?:\/\/(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2})(:\d+)?(\/|$)/i;

const clean = (value) => String(value || "").trim().replace(/\/+$/, "");
const isPublicHttps = (url) => /^https:\/\//i.test(url || "") && !LOCAL_URL.test(url);
const localAllowed = (env) => env.NODE_ENV === "development" || env.NODE_ENV === "test";

// The web app: FRONTEND_URL, otherwise the first public https entry of
// FRONTEND_URLS (the list also used for CORS).
function webAppUrl(env = process.env) {
  const single = clean(env.FRONTEND_URL);
  if (single) return single;
  const list = String(env.FRONTEND_URLS || "").split(",").map(clean).filter(Boolean);
  const listed = list.find(isPublicHttps) || list[0];
  if (listed) return listed;
  return localAllowed(env) ? "http://localhost:5173" : null;
}

// This API, which serves the password reset page.
function resetPageUrl(env = process.env) {
  const configured = clean(env.RESET_PASSWORD_BASE_URL) || clean(env.BACKEND_URL);
  if (configured) return configured;
  return localAllowed(env) ? `http://localhost:${env.PORT || 5002}` : null;
}

module.exports = { webAppUrl, resetPageUrl, isPublicHttps };
