const express = require("express");
const { webAppUrl } = require("../config/urls");
const router = express.Router();
const mongoose = require("mongoose");
const User = require("../models/User");
const Stockist = require("../models/Stockist");
const Purchaser = require("../models/Purchaser");
const PurchaseCardRequest = require("../models/PurchaseCardRequest");
const { authenticate, resolveSession } = require("../middleware/auth");
const { recordApproval } = require("../services/purchasingApprovalService");
const { sendMail } = require("../utils/mailer");
const { describeError } = require("../utils/safeLog");
const { purchasingCardLimiter } = require("../middleware/rateLimiters");
const escapeHtml = require("../utils/escapeHtml");

// Every listed stockist is emailed, so the list is bounded.
const MAX_CARD_STOCKISTS = 50;

// In-memory SSE clients registry: stockistId -> array of response objects
const sseClients = new Map();

async function resolveTargetPurchaser(requester, claimedId) {
  const own = {
    name: requester.medicalName || requester.fullName || requester.name,
    email: requester.email,
  };
  const claimed = claimedId ? String(claimedId) : null;
  const denied = { status: 403, error: "You cannot request a card for that purchaser." };

  if (requester.role === "purchaser") {
    if (claimed && claimed !== String(requester._id)) return denied;
    return { display: { ...own, purchaserId: requester._id, photo: requester.photo } };
  }
  if (!claimed) return { display: own };
  if (!["admin", "user", "medical_owner"].includes(requester.role)) return denied;
  if (!mongoose.Types.ObjectId.isValid(claimed)) {
    return { status: 400, error: "Invalid purchaser id" };
  }

  const purchaser = await Purchaser.findById(claimed)
    .select("fullName email photo createdBy")
    .lean();
  const isMine = purchaser && String(purchaser.createdBy) === String(requester._id);
  if (!purchaser || (requester.role !== "admin" && !isMine)) return denied;

  return {
    display: {
      name: purchaser.fullName,
      email: purchaser.email,
      purchaserId: purchaser._id,
      photo: purchaser.photo,
    },
  };
}

// POST /api/purchasing-card/request
// Body: { stockistIds: [id1, id2, id3] }
// Creates a request, requires at least 3 stockists, notifies them by email
router.post("/request", authenticate, purchasingCardLimiter, async (req, res) => {
  try {
    const requester = req.user;
    if (!requester)
      return res
        .status(401)
        .json({ success: false, message: "Not authenticated" });

    const {
      stockistIds,
      purchaserId,
    } = req.body || {};
    if (!Array.isArray(stockistIds) || stockistIds.length < 3) {
      return res.status(400).json({
        success: false,
        message: "Please select at least 3 stockists",
      });
    }

    const normalizedStockistIds = [...new Set(stockistIds.map(String))];
    if (normalizedStockistIds.length > MAX_CARD_STOCKISTS) {
      return res.status(400).json({
        success: false,
        message: `Please select at most ${MAX_CARD_STOCKISTS} stockists`,
      });
    }
    if (normalizedStockistIds.some((sid) => !mongoose.Types.ObjectId.isValid(sid))) {
      return res.status(400).json({
        success: false,
        message: "Invalid stockist selection",
      });
    }

    // Validate stockists exist
    const stockists = await Stockist.find({
      _id: { $in: normalizedStockistIds },
      status: "approved",
      approved: true,
    }).lean();
    if (stockists.length < 3 || stockists.length !== normalizedStockistIds.length) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid stockist selection" });
    }

    // Which purchaser record the approval will mark, taken from the account
    // or checked against it. Display details never come from the body.
    const target = await resolveTargetPurchaser(requester, purchaserId);
    if (target.error) {
      return res.status(target.status).json({ success: false, message: target.error });
    }

    // Create request and generate per-stockist approval tokens
    const crypto = require("crypto");
    const approvalTokens = normalizedStockistIds.map((sid) => ({
      stockist: sid,
      token: crypto.randomBytes(18).toString("hex"),
      used: false,
    }));

    const reqDoc = new PurchaseCardRequest({
      requester: requester._id,
      stockists: normalizedStockistIds,
      approvalTokens,
      requesterDisplay: target.display,
    });
    await reqDoc.save();

    // Broadcast to any connected SSE clients for the selected stockists
    try {
      broadcastNewRequest(reqDoc);
    } catch (e) {
      console.warn(
        "Failed to broadcast new purchasing request",
        e && e.message
      );
    }


    // Mark requester as having an active request (best-effort).
    // `req.user` is a plain object from auth middleware, so it has no `.save()`.
    if (requester?._id && (requester.role === "user" || requester.role === "admin")) {
      await User.findByIdAndUpdate(requester._id, {
        $set: { purchasingCardRequested: true },
      }).catch((e) => {
        console.warn("Failed to flag purchasingCardRequested:", e && e.message);
      });
    }

    // Mark user session as requested for quick UI feedback
    if (requester && typeof requester.save === "function") {
      requester.purchasingCardRequested = true;
      try {
        await requester.save();
      } catch (saveErr) {
        console.warn("Failed to update requester requested flag:", saveErr.message);
      }
    }

    // Notify selected stockists via email (best-effort). Do not await each
    // sendMail serially to avoid long blocking operations; run them and
    // catch errors so promise rejections don't escape.
    for (const s of stockists) {
      if (!s || !s.email) continue;
      try {
        const tokenObj = reqDoc.approvalTokens.find(
          (t) => String(t.stockist) === String(s._id)
        );
        const webApp = webAppUrl();
        const approveLink = webApp && (tokenObj ? `${webApp}/approve?token=${tokenObj.token}` : `${webApp}/`);
        if (!webApp) console.error("Approval email sent without a link: FRONTEND_URL is not set");

        // fire-and-forget with explicit catch
        sendMail({
          to: s.email,
          subject: "Purchasing Card Approval Request",
          html: `<p>Hello ${escapeHtml(s.name || s.contactPerson || "Stockist")},</p>
                  <p>${
                    escapeHtml(requester.medicalName || requester.fullName || requester.email)
                  } has requested a Purchasing Card and selected you as a verifier. ${approveLink ? "You may approve the request by clicking the button below." : "Please sign in to Meditrap to review the request."}</p>
                  ${approveLink ? `<p><a href="${approveLink}" style="display:inline-block;padding:10px 14px;background:#0ea5a4;color:white;border-radius:6px;text-decoration:none">Approve Request</a></p>` : ""}
                  <p>Request ID: ${reqDoc._id}</p>`,
        }).catch((mailErr) => {
          console.warn(
            "Failed to notify stockist (async):",
            s._id,
            mailErr && mailErr.message
          );
        });
      } catch (mailErr) {
        console.warn(
          "Failed to schedule notification for stockist",
          s && s._id,
          mailErr && mailErr.message
        );
      }
    }

    return res.json({
      success: true,
      message: "Request submitted and stockists notified",
      requestId: reqDoc._id,
    });
  } catch (err) {
    console.error("Purchasing card request error:", describeError(err));
    return res.status(500).json({ success: false, message: "Failed to submit purchasing card request" });
  }
});

// SSE endpoint: clients can connect and listen for new requests targeted to them
// Client should connect with ?token=<jwt> where token is the stockist's auth token
router.get("/stream", async (req, res) => {
  try {
    const token = req.query.token;
    if (!token || typeof token !== "string") return res.status(401).send("Missing token");
    let session;
    try {
      session = await resolveSession(token);
    } catch (e) {
      return res.status(401).send("Invalid token");
    }
    if (session.failure || session.user.role !== "stockist") {
      return res.status(401).send("Invalid token");
    }

    const stockistId = String(session.user._id);

    // Set SSE headers
    const origin = req.headers.origin;
    const allowedOrigins = Array.isArray(global.__ALLOWED_ORIGINS__)
      ? global.__ALLOWED_ORIGINS__
      : [];
    const allowOrigin = origin && allowedOrigins.includes(origin) ? origin : null;
    if (!allowOrigin) {
      return res.status(403).send("Origin not allowed");
    }

    res.writeHead(200, {
      Connection: "keep-alive",
      "Cache-Control": "no-cache",
      "Content-Type": "text/event-stream",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Credentials": "true",
    });

    // Send initial comment
    res.write(`: connected\n\n`);

    // Register client
    const arr = sseClients.get(String(stockistId)) || [];
    res.sessionToken = token;
    arr.push(res);
    sseClients.set(String(stockistId), arr);

    // Clean up on close
    req.on("close", () => {
      const clients = sseClients.get(String(stockistId)) || [];
      sseClients.set(
        String(stockistId),
        clients.filter((r) => r !== res)
      );
    });
  } catch (e) {
    console.error("SSE stream error", e && e.message);
    try {
      res.status(500).end();
    } catch (e) {}
  }
});

// Helper: broadcast a new request doc to connected stockist clients. A stream
// whose session has since ended is closed instead.
const broadcastNewRequest = async (reqDoc) => {
  try {
    if (!reqDoc || !Array.isArray(reqDoc.stockists)) return;
    for (const sid of reqDoc.stockists) {
      for (const res of sseClients.get(String(sid)) || []) {
        try {
          const session = await resolveSession(res.sessionToken);
          if (session.failure) {
            res.end();
            continue;
          }
          res.write(`event: newRequest\n`);
          res.write(`data: ${JSON.stringify(reqDoc)}\n\n`);
        } catch (e) {
          res.end();
        }
      }
    }
  } catch (e) {
    console.error("broadcastNewRequest error", e && e.message);
  }
};

// GET /api/purchasing-card/requests - stockist (authenticated) can list pending requests including those where they are listed
router.get("/requests", authenticate, async (req, res) => {
  try {
    const user = req.user;
    const stockist = user && user.role === "stockist" ? user : null;
    if (!stockist)
      return res.status(403).json({
        success: false,
        message: "Only stockists can list approval requests",
      });

    console.debug("Listing requests for stockist", {
      stockistId: stockist._id,
    });

    // Only return requests that are pending and have NOT been approved by
    // the authenticated stockist. Use $not + $elemMatch to ensure we exclude
    // any document where approvals array contains an entry for this stockist.
    const requests = await PurchaseCardRequest.find({
      stockists: stockist._id,
      status: "pending",
      approvals: { $not: { $elemMatch: { stockist: stockist._id } } },
    })
      .populate("requester", "medicalName email")
      .sort({ createdAt: -1 });
    return res.json({ success: true, data: requests });
  } catch (err) {
    console.error("List requests error:", describeError(err));
    return res.status(500).json({ success: false, message: "Failed to list requests" });
  }
});

// POST /api/purchasing-card/approve/:requestId - a listed stockist approves.
// The caller is identified by the token alone; the body is ignored.
router.post("/approve/:requestId", authenticate, async (req, res) => {
  try {
    if (req.user.role !== "stockist") {
      return res.status(403).json({
        success: false,
        message: "Only stockists can approve requests",
      });
    }
    const { requestId } = req.params;
    if (!/^[a-f\d]{24}$/i.test(requestId)) {
      return res.status(400).json({ success: false, message: "Invalid request id" });
    }

    const { outcome, approvals } = await recordApproval(requestId, req.user._id);
    if (outcome === "not_found") {
      return res.status(404).json({ success: false, message: "Request not found" });
    }
    if (outcome === "not_pending") {
      return res.status(400).json({ success: false, message: "Request no longer pending" });
    }
    const messages = {
      duplicate: "Already approved",
      recorded: "Approval recorded",
      approved: "Request approved and purchaser granted",
    };
    return res.json({ success: true, message: messages[outcome], approvals });
  } catch (err) {
    console.error("Approve request error:", describeError(err));
    return res.status(500).json({ success: false, message: "Failed to approve request" });
  }
});

// Public status endpoint to let a requester poll approval progress
// GET /api/purchasing-card/status/:id
router.get("/status/:id", authenticate, async (req, res) => {
  try {
    const { id } = req.params;
    const reqDoc = await PurchaseCardRequest.findById(id).lean();
    if (!reqDoc)
      return res
        .status(404)
        .json({ success: false, message: "Request not found" });
    const isAdmin = req.user && req.user.role === "admin";
    const isRequester =
      reqDoc.requester && String(reqDoc.requester) === String(req.user._id);
    const isStockist =
      Array.isArray(reqDoc.stockists) &&
      reqDoc.stockists.some((sid) => String(sid) === String(req.user._id));

    if (!isAdmin && !isRequester && !isStockist) {
      return res
        .status(403)
        .json({ success: false, message: "Not authorized to view request status" });
    }

    return res.json({
      success: true,
      data: {
        status: reqDoc.status,
        approvals: (reqDoc.approvals || []).length,
      },
    });
  } catch (err) {
    console.error("PurchaseCard status error:", describeError(err));
    return res.status(500).json({ success: false, message: "Failed to fetch request status" });
  }
});

// ---------- Approval from the emailed link ----------
// The email opens the website's /approve page. Nothing here changes on GET,
// because mail scanners and link previews follow links. Approving needs a
// signed-in, listed stockist and an explicit POST.

const EMAIL_TOKEN = /^[a-f0-9]{16,128}$/;

// GET /api/purchasing-card/approve-web?token=... - static page, no database access.
router.get("/approve-web", (req, res) => {
  const { token } = req.query || {};
  if (typeof token !== "string" || !EMAIL_TOKEN.test(token)) {
    return res.status(400).send("Invalid approval link");
  }
  const base = webAppUrl();
  const target = base && `${base}/approve?token=${token}`.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  return res.type("html").send(`<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Purchasing card approval</title>
<h1>Purchasing card approval</h1>
<p>Nothing has been approved yet. Sign in as the invited stockist to review and confirm the request.</p>
${target ? `<p><a href="${target}">Review request</a></p>` : ""}`);
});

// The signed-in stockist's own entry for an emailed token, or null. A token
// that belongs to another stockist looks the same as one that does not exist.
async function findEmailEntry(req) {
  const { token } = req.body || {};
  if (typeof token !== "string" || !EMAIL_TOKEN.test(token)) return null;
  const doc = await PurchaseCardRequest.findOne({ "approvalTokens.token": token }).lean();
  if (!doc) return null;
  const mine = String(req.user._id);
  const entry = doc.approvalTokens.find((t) => t.token === token);
  const listed = (doc.stockists || []).some((s) => String(s) === mine);
  if (!entry || String(entry.stockist) !== mine || !listed) return null;
  const alreadyApproved = (doc.approvals || []).some((a) => String(a.stockist) === mine);
  return { doc, entry, token, alreadyApproved };
}

const requireStockist = (req, res, next) =>
  req.user.role === "stockist"
    ? next()
    : res.status(403).json({ success: false, message: "Only stockists can approve requests" });

const emailRoute = (handler) => async (req, res) => {
  try {
    const found = await findEmailEntry(req);
    if (!found) return res.status(404).json({ success: false, message: "Request not found" });
    return await handler(req, res, found);
  } catch (err) {
    console.error("Email approval error:", describeError(err));
    return res.status(500).json({ success: false, message: "Failed to process approval" });
  }
};

// POST /api/purchasing-card/approve-email/preview  { token } - read only.
router.post(
  "/approve-email/preview",
  authenticate,
  requireStockist,
  emailRoute(async (req, res, { doc, entry, alreadyApproved }) =>
    res.json({
      success: true,
      data: {
        requestId: doc._id,
        requesterName: doc.requesterDisplay?.name || null,
        requesterEmail: doc.requesterDisplay?.email || null,
        status: doc.status,
        alreadyApproved,
        linkUsed: Boolean(entry.used),
      },
    }),
  ),
);

// POST /api/purchasing-card/approve-email  { token } - the confirmation.
router.post(
  "/approve-email",
  authenticate,
  requireStockist,
  emailRoute(async (req, res, { doc, entry, token, alreadyApproved }) => {
    const used = () =>
      res.status(400).json({ success: false, message: "This approval link has already been used" });
    if (entry.used) return used();
    if (alreadyApproved) return res.json({ success: true, message: "Already approved" });
    if (doc.status !== "pending") {
      return res.status(400).json({ success: false, message: "Request no longer pending" });
    }

    // Spend the link atomically, so parallel submissions act once.
    const spent = await PurchaseCardRequest.findOneAndUpdate(
      { _id: doc._id, status: "pending", approvalTokens: { $elemMatch: { token, used: false } } },
      { $set: { "approvalTokens.$.used": true } },
    );
    if (!spent) return used();

    const { outcome, approvals } = await recordApproval(doc._id, req.user._id);
    if (outcome === "not_pending" || outcome === "not_found") {
      return res.status(400).json({ success: false, message: "Request no longer pending" });
    }
    const messages = {
      duplicate: "Already approved",
      recorded: "Approval recorded",
      approved: "Request approved and purchaser granted",
    };
    return res.json({ success: true, message: messages[outcome], approvals });
  }),
);

module.exports = router;
