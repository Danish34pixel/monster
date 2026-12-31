// Keeps ?page= and ?limit= inside sane bounds.
const clamp = (value, fallback, max) =>
  Math.min(max, Math.max(1, Number.parseInt(value, 10) || fallback));

module.exports = (query = {}, { limit = 10, maxLimit = 1000 } = {}) => ({
  page: clamp(query.page, 1, 100000),
  limit: clamp(query.limit, limit, maxLimit),
});
