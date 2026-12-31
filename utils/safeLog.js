// Helpers that keep credentials, reset tokens and personal data out of logs.

const REDACTIONS = [
  // Password-reset links and API paths carry the token as a path segment.
  [/(reset-password\/)[^\s/?#"']+/gi, "$1[redacted]"],
  [/(Failed to decode param\s+)'[^']*'/gi, "$1'[redacted]'"],
  [/\b(mongodb(?:\+srv)?|redis|rediss|amqp|smtp):\/\/[^\s@/]+@/gi, "$1://[redacted]@"],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted-jwt]"],
  [/\bBearer\s+[^\s"']+/gi, "Bearer [redacted]"],
  [/\b(password|passwd|pass|pwd|secret|token|otp)(["']?\s*[:=]\s*["']?)[^\s"',&}]+/gi, "$1$2[redacted]"],
  // MongoDB duplicate-key errors echo the stored value.
  [/dup key:\s*\{[^}]*\}/gi, "dup key: { [redacted] }"],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[redacted-email]"],
  [/\b[a-f0-9]{32,}\b/gi, "[redacted-token]"],
];

function redact(value) {
  return REDACTIONS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    String(value ?? ""),
  );
}

// Safe summary of an error: never the whole object, which can carry request
// bodies (body-parser) or rejected field values (mongoose).
function describeError(err) {
  if (!err || typeof err !== "object") return { message: redact(err) };
  const frames = String(err.stack || "")
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 6)
    .map((line) => line.trim());
  return {
    name: err.name,
    code: err.code,
    status: err.status || err.statusCode,
    message: redact(err.message),
    ...(frames.length ? { at: frames } : {}),
  };
}

module.exports = { redact, describeError };
