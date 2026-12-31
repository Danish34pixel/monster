// One rule for "may this account still use a session?", applied on every
// protected request and on token refresh.
//
// Pending-payment, pending-verification and expired medical owners/purchasers
// keep their session on purpose: they need it to pay or to check approval.
// Feature routes gate them separately (requireActiveAccount).

const REVOKED_STATES = new Set(["declined", "rejected", "suspended", "blocked", "revoked"]);

function isAccessRevoked(account, role) {
  if (!account) return true;
  if (account.declined === true) return true;
  if (REVOKED_STATES.has(account.accountStatus)) return true;

  // Login already requires an approved stockist / staff member.
  if (role === "stockist") {
    return Boolean(account.status) && account.status !== "approved";
  }
  if (role === "staff") {
    const status =
      account.approvalStatus || (account.approved === false ? "pending" : "approved");
    return status !== "approved";
  }
  return false;
}

module.exports = { isAccessRevoked };
