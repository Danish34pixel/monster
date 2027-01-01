// Self-contained hosted checkout page for stockist billing. Opened by the web
// app (same tab) and the mobile app (in-app browser). The payment token is
// passed in the URL #fragment, so it is never sent to / logged by any server.
function renderStockistCheckoutPage(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Meditrap payment</title>
<style>
  body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f3f6fb;color:#0f172a;display:flex;min-height:100vh;align-items:center;justify-content:center}
  .card{background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(15,23,42,.08);padding:28px;max-width:420px;width:calc(100% - 32px)}
  h1{font-size:20px;margin:0 0 6px}
  p{color:#475569;line-height:1.5;margin:8px 0}
  .row{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid #e2e8f0;font-size:15px}
  button{width:100%;margin-top:18px;padding:14px;border:0;border-radius:10px;background:#2563eb;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
  button[disabled]{opacity:.6;cursor:default}
  .err{color:#b91c1c}.ok{color:#15803d}
</style>
</head>
<body>
<div class="card">
  <h1>Meditrap stockist payment</h1>
  <p id="msg">Loading…</p>
  <div id="rows"></div>
  <button id="go" style="display:none">Continue</button>
</div>
<script src="https://checkout.razorpay.com/v1/checkout.js" nonce="${nonce}"></script>
<script nonce="${nonce}">
(function () {
  var API = location.origin + "/api/stockist-payment";
  var token = (location.hash.match(/[#&]t=([^&]+)/) || [])[1];
  var msg = document.getElementById("msg");
  var rows = document.getElementById("rows");
  var go = document.getElementById("go");

  // Indian calendar date, whatever the device's time zone.
  function day(v, offset) { return new Date(new Date(v).getTime() + (offset || 0) * 86400000).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }); }
  function monthName(v) { return new Date(v).toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "Asia/Kolkata" }); }
  function say(t, cls) { msg.textContent = t; msg.className = cls || ""; }
  function row(a, b) { var d = document.createElement("div"); d.className = "row"; var x = document.createElement("span"); x.textContent = a; var y = document.createElement("strong"); y.textContent = b; d.appendChild(x); d.appendChild(y); rows.appendChild(d); }

  function call(method, path, body) {
    return fetch(API + path, {
      method: method,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + decodeURIComponent(token) },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) { return r.json().then(function (j) { if (!r.ok || j.success === false) { var e = new Error(j.message || "Request failed"); e.data = j; throw e; } return j; }); });
  }

  function openCheckout(opts) {
    return new Promise(function (resolve, reject) {
      var rz = new Razorpay(Object.assign({}, opts, {
        theme: { color: "#2563eb" },
        handler: resolve,
        modal: { ondismiss: function () { reject(new Error("Payment was cancelled.")); } }
      }));
      rz.on("payment.failed", function (r) { reject(new Error((r && r.error && r.error.description) || "Payment failed.")); });
      rz.open();
    });
  }

  function payRegistration(s) {
    return call("POST", "/registration/order").then(function (o) {
      return openCheckout({ key: o.keyId, amount: o.amount, currency: o.currency, order_id: o.orderId, name: "Meditrap", description: "Stockist registration fee", prefill: { name: o.name, email: o.email, contact: o.phone } });
    }).then(function (r) {
      return call("POST", "/registration/verify", { razorpay_payment_id: r.razorpay_payment_id, razorpay_order_id: r.razorpay_order_id, razorpay_signature: r.razorpay_signature });
    });
  }

  // One-time payment of an overdue month. The server reuses an open order and
  // recognises one that was already paid, so refreshing or retrying is safe.
  function payOverdue() {
    return call("POST", "/overdue/order").then(function (o) {
      if (!o.paymentRequired) return o;
      return openCheckout({ key: o.keyId, amount: o.amount, currency: o.currency, order_id: o.orderId, name: "Meditrap", description: "One-time overdue maintenance", prefill: { name: o.name, email: o.email, contact: o.phone } }).then(function (r) {
        return call("POST", "/overdue/verify", { razorpay_payment_id: r.razorpay_payment_id, razorpay_order_id: r.razorpay_order_id, razorpay_signature: r.razorpay_signature });
      });
    });
  }

  function setupAutopay() {
    return call("POST", "/autopay/subscription").then(function (o) {
      // Server reuses one subscription per stockist; nothing more to authorize.
      if (o.alreadyAuthorized) return { alreadyAuthorized: true };
      return openCheckout({ key: o.keyId, subscription_id: o.subscriptionId, name: "Meditrap", description: o.startsAt ? "\\u20B9" + o.amount / 100 + " per month from " + day(o.startsAt) : "Monthly maintenance auto-pay", prefill: { name: o.name, email: o.email, contact: o.phone } }).then(function (r) {
        return call("POST", "/autopay/verify", { razorpay_payment_id: r.razorpay_payment_id, razorpay_subscription_id: r.razorpay_subscription_id, razorpay_signature: r.razorpay_signature });
      });
    });
  }

  // Everything is paid and auto-pay is on: send the stockist to the login page
  // of the site this page is served from (production: the frontend domain).
  function loginUrl() {
    var h = location.hostname;
    var local = h === "localhost" || h.indexOf("127.") === 0;
    return (local ? "http://localhost:5173" : location.origin) + "/stockist-login";
  }

  var redirecting = false;
  function finish(s) {
    if (redirecting) return;
    redirecting = true;
    go.style.display = "none";
    say((s && s.status === "approved" ? "All set." + (s.nextRecurringDate ? " Next payment: " + day(s.nextRecurringDate) + "." : "") : "Payment received. Your account is pending admin approval.") + " Redirecting to login\u2026", "ok");
    setTimeout(function () { location.href = loginUrl(); }, 2000);
  }

  function render(notice) {
    call("GET", "/status").then(function (r) {
      var s = r.data;
      rows.innerHTML = "";
      row("Registration fee", s.registrationFee === 0 ? "FREE" : s.registrationFeeStatus === "paid" ? "Paid" : "\\u20B9" + s.registrationFee);
      if (s.freeUntil && new Date(s.freeUntil) > new Date()) row("Free maintenance until", day(s.freeUntil, -1));
      row("Monthly maintenance", "\\u20B9" + s.maintenanceFee + " / month");
      if (s.credit) {
        row("Registration credit left", "\\u20B9" + s.credit.remaining + " of \\u20B9" + s.credit.total);
        s.credit.schedule.forEach(function (e) { row("\\u20B9" + e.amount + " from credit", day(e.date) + (e.applied ? " (used)" : "")); });
        if (s.credit.state === "on_hold") row("Credit status", "On hold, contact support");
      }
      if (s.overdue) {
        row("Overdue since", day(s.overdue.dueDate));
        if (s.overdue.waivedPeriods.length) row("Waived, nothing to pay", s.overdue.waivedPeriods.map(monthName).join(", "));
        row("One-time payment now", "\\u20B9" + s.overdue.amount);
        row("Next recurring payment", "\\u20B9" + s.maintenanceFee + " on " + day(s.nextRecurringDate));
      }
      else if (s.newPolicy && !s.lastMaintenancePaidAt && s.firstPaymentDate) row("First payment", day(s.firstPaymentDate));
      else if (s.newPolicy && s.nextRecurringDate) row("Next recurring payment", "\\u20B9" + s.maintenanceFee + " on " + day(s.nextRecurringDate));
      else if (s.maintenanceNextDueDate) row("Next due", day(s.maintenanceNextDueDate));

      var needReg = s.registrationFeeStatus !== "paid";
      if (s.maintenanceRequired && !needReg && s.maintenanceAutopay === "paused") {
        go.style.display = "none";
        say("Your auto-pay is paused. Please contact support to resume it. A new auto-pay cannot be created while it is paused.", "err");
        return;
      }
      if (s.maintenanceRequired && !needReg && s.maintenanceAutopay === "pending") {
        go.style.display = "none";
        say("Your latest auto-pay charge is still being retried. No new auto-pay is created while it is pending. Please check again later.", "err");
        return;
      }
      var needAuto = s.maintenanceRequired && !needReg && (s.maintenanceAutopay !== "authorized" || s.blocked || s.inGrace);

      if (!needReg && !needAuto) { finish(s); return; }

      if (!needReg && s.overdue) {
        say((notice ? notice + " " : "") + "Your maintenance is overdue. Pay \\u20B9" + s.overdue.amount + " once now. This does not start auto-pay. Once you enable auto-pay, \\u20B9" + s.maintenanceFee + " is charged on " + day(s.nextRecurringDate) + " and then on the 1st of every month.");
        go.textContent = "Pay \\u20B9" + s.overdue.amount + " once";
        go.style.display = "block"; go.disabled = false;
        go.onclick = function () {
          go.disabled = true;
          payOverdue().then(function (r) { render(r.message); }).catch(function (e) { say(e.message, "err"); go.disabled = false; });
        };
        return;
      }

      say((notice ? notice + " " : "") + (needReg
        ? "Pay the one-time registration fee, then enable monthly auto-pay. Nothing is charged during your free months."
        : (s.blocked || s.inGrace ? "Your monthly maintenance is overdue. Pay now to continue." : s.newPolicy && s.nextRecurringDate ? "Enable auto-pay: \\u20B9" + s.maintenanceFee + " on " + day(s.nextRecurringDate) + " and then on the 1st of every month."
        : "Enable monthly auto-pay to avoid interruptions.")));
      go.textContent = needReg ? "Pay \\u20B9" + s.registrationFee + " & continue" : "Set up auto-pay (\\u20B9" + s.maintenanceFee + "/month)";
      go.style.display = "block"; go.disabled = false;
      go.onclick = function () {
        go.disabled = true;
        var p = needReg ? payRegistration(s).then(function () { return setupAutopay(); }) : setupAutopay();
        p.then(function (r) {
          if (r && r.alreadyAuthorized) {
            // Only leave this page when the backend confirms the account is in good standing.
            return call("GET", "/status").then(function (st) {
              var d = st.data;
              if (d.registrationFeeStatus === "paid" && (!d.maintenanceRequired || (d.maintenanceAutopay === "authorized" && !d.blocked && !d.inGrace))) { finish(d); return; }
              go.style.display = "none"; say("Auto-pay is already enabled. Your maintenance charge is processed automatically; if one is pending, access resumes shortly after it succeeds.", "ok");
            });
          }
          render();
        }).catch(function (e) {
          if (e.data && e.data.overduePaymentRequired) { render(); return; }
          say(e.message, "err"); go.disabled = false;
        });
      };
    }).catch(function (e) { go.style.display = "none"; say(e.message || "Unable to load payment details.", "err"); });
  }

  if (!token) { say("This payment link is missing its session. Please go back to the app and try again.", "err"); return; }
  render();
})();
</script>
</body>
</html>`;
}

module.exports = { renderStockistCheckoutPage };
