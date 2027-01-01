const { webAppUrl, resetPageUrl, isPublicHttps } = require("./urls");

// Development conveniences (open CORS, debug routes) must be asked for by name.
// An unset or misspelt NODE_ENV behaves like production.
const isDevelopment = (env = process.env) => env.NODE_ENV === "development";

// Files are uploaded as multipart (limited by multer), so JSON and form bodies
// only carry text. The largest legitimate one is a list of up to 1000 ids.
const BODY_LIMIT = "1mb";

const MODES = ["production", "development", "test"];

// errors stop the server from starting. deployProblems are logged at startup
// and fail `npm run preflight`; they do not stop a running deployment.
function checkEnvironment(env = process.env) {
  const errors = [];
  const deployProblems = [];
  if (!(env.MONGO_URI || env.MONGODB_URI || env.DB_URI)) errors.push("MONGO_URI is not set");
  for (const key of ["JWT_SECRET", "JWT_REFRESH_SECRET"]) {
    if (!env[key] || env[key].length < 32) errors.push(`${key} must be at least 32 characters`);
  }
  if (!MODES.includes(env.NODE_ENV)) {
    deployProblems.push(
      `NODE_ENV is ${env.NODE_ENV ? "not a recognised value" : "not set"}; production rules apply. Set NODE_ENV=production.`,
    );
  }
  if (!isDevelopment(env) && env.NODE_ENV !== "test") {
    const origins = String(env.FRONTEND_URLS || env.FRONTEND_URL || "").split(",").map((o) => o.trim()).filter(Boolean);
    if (!origins.length) deployProblems.push("FRONTEND_URL or FRONTEND_URLS is not set; browsers will be refused");
    else if (!origins.every((o) => o.startsWith("https://"))) deployProblems.push("every web origin must use https");
    if (!isPublicHttps(webAppUrl(env))) {
      deployProblems.push("approval email links need FRONTEND_URL (or FRONTEND_URLS) to be a public https address");
    }
    if (!isPublicHttps(resetPageUrl(env))) {
      deployProblems.push("password reset links need BACKEND_URL or RESET_PASSWORD_BASE_URL to be a public https address");
    }
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      deployProblems.push("RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is not set; payments cannot be taken or confirmed");
    }
    if (env.CLOUDINARY_DISABLED === "1" || !env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
      deployProblems.push("CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET are required; every upload will fail");
    }
    if (!(env.SMTP_USER || env.EMAIL_USER) || !(env.SMTP_PASS || env.EMAIL_PASS)) {
      deployProblems.push("SMTP_USER and SMTP_PASS (or EMAIL_USER and EMAIL_PASS) are required; no email will be sent");
    }
    if (String(env.USE_ETHEREAL || "").trim().toLowerCase() === "true") {
      deployProblems.push("USE_ETHEREAL must not be true in production; email would go to a test inbox");
    }
    if (env.ALLOW_LOCAL_ORIGINS === "1") deployProblems.push("remove ALLOW_LOCAL_ORIGINS from production; it lets localhost pages call the API");
    if (env.ENFORCE_HTTPS === "0") deployProblems.push("remove ENFORCE_HTTPS=0 from production; plain HTTP requests are accepted");
    if (env.JWT_SECRET && env.JWT_SECRET === env.JWT_REFRESH_SECRET) {
      deployProblems.push("JWT_SECRET and JWT_REFRESH_SECRET must be different");
    }
    if (!env.RAZORPAY_WEBHOOK_SECRET) deployProblems.push("RAZORPAY_WEBHOOK_SECRET is not set; payment webhooks will be refused");
    if (String(env.STOCKIST_PAYMENTS_ENABLED || "").trim().toLowerCase() === "true") {
      if (!env.RAZORPAY_STOCKIST_NEW_PLAN_ID) {
        deployProblems.push("RAZORPAY_STOCKIST_NEW_PLAN_ID is not set; new stockists cannot set up auto-pay");
      } else if (env.RAZORPAY_STOCKIST_NEW_PLAN_ID === env.RAZORPAY_STOCKIST_PLAN_ID) {
        deployProblems.push("RAZORPAY_STOCKIST_NEW_PLAN_ID and RAZORPAY_STOCKIST_PLAN_ID must be different plans");
      }
    }
    if (env.DEBUG_TOKEN || env.DEBUG_API) deployProblems.push("remove DEBUG_TOKEN and DEBUG_API from production");
  }
  return { errors, deployProblems };
}

module.exports = { isDevelopment, BODY_LIMIT, checkEnvironment };
