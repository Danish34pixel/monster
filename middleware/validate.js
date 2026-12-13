// options.failure lets a route answer a failed validation differently, e.g. login
// answers 401 "Invalid credentials" instead of leaking the password rules.
function validateBody(schema, options = {}) {
  return (req, res, next) => {
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      if (options.failure) {
        return res
          .status(options.failure.status)
          .json({ success: false, message: options.failure.message });
      }
      return res.status(400).json({
        success: false,
        message: "Invalid request payload",
        errors: parsed.error.issues.map((i) => ({
          field: i.path.join("."),
          message: i.message,
        })),
      });
    }
    req.body = parsed.data;
    return next();
  };
}

module.exports = {
  validateBody,
};
