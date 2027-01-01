const AdminAudit = require("../models/AdminAudit");
const logger = require("./logger");

// Records who did what. The action has already been saved by then, so a failed
// audit write raises an alert instead of reporting the action as failed.
async function recordAdminAction(req, action, target) {
  const entry = {
    actor: req.user && req.user._id,
    actorEmail: req.user && req.user.email,
    action,
    ...target,
    ip: req.ip,
    userAgent: req.get("User-Agent") || null,
  };
  try {
    await AdminAudit.create(entry);
  } catch (err) {
    logger.alert("audit.write_failed", {
      error: err,
      action,
      actor: String(entry.actor),
      target: String(target.targetUser || target.targetStockist),
    });
  }
}

module.exports = { recordAdminAction };
