// Who may change medicine / company inventory, and for which stockist.
// Both middlewares run after `authenticate`.

const toList = (value) =>
  Array.isArray(value) ? value : value ? [value] : [];

const deny = (res, message) => res.status(403).json({ success: false, message });

// Only admins and (not declined) stockists may create inventory.
function requireInventoryWriter(req, res, next) {
  const role = req.user && req.user.role;
  if (role === "admin") return next();
  if (role === "stockist" && !req.user.declined && req.user.status !== "declined") {
    return next();
  }
  return deny(res, "Access denied. Admin or stockist privileges required.");
}

function refersToSelf(ref, ownId, ownName) {
  const sameName = (name) =>
    Boolean(ownName) && String(name).trim().toLowerCase() === ownName;
  if (typeof ref === "string") {
    return ref.trim() === ownId || sameName(ref);
  }
  if (!ref || typeof ref !== "object") return false;
  const ids = [ref._id, ref.id, ref.value].filter(Boolean);
  const names = [ref.name, ref.label].filter(Boolean);
  if (ids.length === 0 && names.length === 0) return false;
  return ids.every((id) => String(id).trim() === ownId) && names.every(sameName);
}

// Admins may link any stockist. A stockist may link only themselves; the
// stockist list is then rebuilt from the token, not from the request body.
// Every other role may not link stockists at all.
function limitStockistLinks(req, res, next) {
  if (req.user.role === "admin") return next();

  const requested = [
    ...toList(req.body.stockists),
    ...toList(req.body.stockistIds),
  ];
  const isStockist = req.user.role === "stockist";
  const ownId = String(req.user._id);
  const ownName = String(req.user.name || "").trim().toLowerCase();

  if (requested.some((ref) => !isStockist || !refersToSelf(ref, ownId, ownName))) {
    return deny(res, "Access denied. You can only change your own inventory.");
  }

  req.body.stockists = isStockist ? [ownId] : [];
  delete req.body.stockistIds;
  return next();
}

module.exports = { requireInventoryWriter, limitStockistLinks };
