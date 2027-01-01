// One JSON line per security, payment or operational event, so logs can be
// searched and alerted on. Every value is redacted; callers pass ids, codes and
// reasons, never credentials, request bodies or provider payloads.
const { AsyncLocalStorage } = require("node:async_hooks");
const { redact, describeError } = require("./safeLog");

const requests = new AsyncLocalStorage();

function clean(value, depth = 0) {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Error) return describeError(value);
  if (Array.isArray(value)) return depth > 2 ? "[...]" : value.slice(0, 20).map((v) => clean(v, depth + 1));
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    if (depth > 2) return "[...]";
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, depth + 1)]));
  }
  return redact(value).slice(0, 500);
}

function write(level, event, fields) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    event,
    requestId: requests.getStore(),
    ...clean(fields),
  });
  console[level === "info" ? "log" : level](line);
}

module.exports = {
  // Runs `next` so that everything it logs carries this request id.
  withRequestId: (id, next) => requests.run(id, next),
  info: (event, fields = {}) => write("info", event, fields),
  warn: (event, fields = {}) => write("warn", event, fields),
  // Needs a person to look at it: monitoring should page on `"alert":true`.
  alert: (event, fields = {}) => write("error", event, { ...fields, alert: true }),
};
