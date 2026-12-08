const mongoose = require("mongoose");
const pagination = require("../utils/pagination");
const Company = require("../models/Company");
const Stockist = require("../models/Stockist");
const Medicine = require("../models/Medicine");

exports.getCompanies = async (req, res) => {
  try {
    let { page = 1, limit = 10, stockist: stockistId } = req.query;
    page = Number.parseInt(page, 10) || 1;
    limit = Math.min(1000, Math.max(1, Number.parseInt(limit, 10) || 10));

    // The stockist dashboard must not depend on a company appearing in the
    // first global page of results.  Keep the normal list behaviour intact,
    // but allow it to request only companies assigned to one stockist.
    const filter = {};
    if (stockistId) {
      if (!mongoose.Types.ObjectId.isValid(String(stockistId))) {
        return res.status(400).json({
          success: false,
          message: "Invalid stockist id",
        });
      }
      filter.stockists = new mongoose.Types.ObjectId(String(stockistId));
    }

    const totalCompanies = await Company.countDocuments(filter);
    const data = await Company.find(filter)
      .select(
        "name description active stockists stockistNames stockistName createdAt updatedAt",
      )
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    return res.json({
      success: true,
      currentPage: page,
      totalPages: Math.ceil(totalCompanies / limit),
      totalCompanies,
      count: data.length,
      data,
    });
  } catch (err) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch companies" });
  }
};

// GET /api/company/mine - companies of the logged-in stockist (or their staff's
// stockist) with the number of that stockist's medicines per company.
exports.getMyCompanies = async (req, res) => {
  try {
    const role = req.user && req.user.role;
    const sid = role === "stockist" ? req.user._id : role === "staff" ? req.user.stockist : null;
    if (!sid) return res.status(403).json({ success: false, message: "Stockist access required." });
    const q = String(req.query.q || "").trim().slice(0, 60);
    const own = await Stockist.findById(sid).select("companies").lean();
    const or = [{ stockists: sid }];
    if (own && own.companies && own.companies.length) or.push({ _id: { $in: own.companies } });
    const filter = { $or: or, active: { $ne: false } };
    if (q) filter.name = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const companies = await Company.find(filter).select("name description").sort({ name: 1 }).limit(500).lean();
    const counts = await Medicine.aggregate([
      {
        $match: {
          stockists: new mongoose.Types.ObjectId(String(sid)),
          company: { $in: companies.map((c) => c._id) },
          active: { $ne: false },
        },
      },
      { $group: { _id: "$company", n: { $sum: 1 } } },
    ]);
    const byId = new Map(counts.map((c) => [String(c._id), c.n]));
    return res.json({
      success: true,
      count: companies.length,
      data: companies.map((c) => ({ ...c, medicineCount: byId.get(String(c._id)) || 0 })),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch companies" });
  }
};

exports.createCompany = async (req, res) => {
  try {
    const { name, description, active, stockists, stockistIds: bodyStockistIds } = req.body;

    // Combine stockists and stockistIds to be safe
    const combinedIncoming = [
      ...(Array.isArray(stockists) ? stockists : stockists ? [stockists] : []),
      ...(Array.isArray(bodyStockistIds) ? bodyStockistIds : bodyStockistIds ? [bodyStockistIds] : []),
    ];

    const normalizedStockists = combinedIncoming
      .map((item) => {
        if (!item) return null;
        if (typeof item === "object") {
          const sid = item._id || item.id || item.value;
          if (sid && mongoose.Types.ObjectId.isValid(String(sid)))
            return String(sid);
          const sname = item.name || item.label;
          if (typeof sname === "string" && sname.trim()) return sname.trim();
          return null;
        }
        if (typeof item === "string") return item.trim();
        return null;
      })
      .filter(Boolean);

    const idCandidates = normalizedStockists.filter((item) =>
      mongoose.Types.ObjectId.isValid(String(item)),
    );
    const rawNameCandidates = normalizedStockists.filter(
      (item) => !mongoose.Types.ObjectId.isValid(String(item)),
    );

    const query = [];
    if (idCandidates.length > 0) {
      query.push({ _id: { $in: idCandidates } });
    }
    if (rawNameCandidates.length > 0) {
      query.push({
        name: {
          $in: rawNameCandidates.map(
            (n) => new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
          ),
        },
      });
    }

    const stockistDocs =
      query.length > 0
        ? await Stockist.find({ $or: query }).select("name").lean()
        : [];

    const resolvedIdsFromDocs = stockistDocs.map((s) => String(s._id));
    const matchedNames = stockistDocs
      .map((s) => String(s.name).trim())
      .filter(Boolean);

    // Final list of IDs: resolved from docs + any original IDs provided
    const finalStockistIds = Array.from(new Set([...resolvedIdsFromDocs, ...idCandidates]));

    // Final list of names: matched from docs + any raw name candidates that weren't resolved to docs
    const finalStockistNames = Array.from(
      new Set([
        ...matchedNames,
        ...rawNameCandidates.filter(
          (n) =>
            !matchedNames.some((m) => m.toLowerCase() === n.toLowerCase()),
        ),
      ]),
    );

    // Automatically add the creator if they are a stockist and not already present
    if (
      req.user &&
      req.user.role === "stockist" &&
      mongoose.Types.ObjectId.isValid(String(req.user._id))
    ) {
      const creatorId = String(req.user._id);
      if (!finalStockistIds.includes(creatorId)) {
        finalStockistIds.push(creatorId);
      }
      const creatorName =
        typeof req.user.name === "string" && req.user.name.trim()
          ? req.user.name.trim()
          : typeof req.user.title === "string" && req.user.title.trim()
            ? req.user.title.trim()
            : null;
      if (
        creatorName &&
        !finalStockistNames.some((n) => n.toLowerCase() === creatorName.toLowerCase())
      ) {
        finalStockistNames.push(creatorName);
      }
    }

    const payload = {
      name: name.trim(),
      description: description || "",
      active: typeof active === "boolean" ? active : true,
      stockists: finalStockistIds,
      stockistNames: finalStockistNames,
      stockistName: finalStockistNames[0] || "",
    };

    const company = await Company.create(payload);

    let updateResult = null;
    if (finalStockistIds.length > 0) {
      updateResult = await Stockist.updateMany(
        { _id: { $in: finalStockistIds } },
        {
          $addToSet: {
            companies: company._id,
            companyNames: company.name,
          },
        },
      );
    }

    return res.status(201).json({
      success: true,
      data: company,
      updateResult,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return res
        .status(409)
        .json({ success: false, message: "Company already exists" });
    }
    return res
      .status(500)
      .json({ success: false, message: "Failed to create company" });
  }
};

exports.updateCompany = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid ID" });
    }

    const { name, description, active, stockists } = req.body;
    const oldCompany = await Company.findById(id).lean();
    if (!oldCompany) {
      return res
        .status(404)
        .json({ success: false, message: "Company not found" });
    }

    const normalizedStockists = Array.isArray(stockists)
      ? stockists
          .map((item) => {
            if (!item) return null;
            if (typeof item === "object") {
              const sid = item._id || item.id || item.value;
              if (sid && mongoose.Types.ObjectId.isValid(String(sid)))
                return String(sid);
              const sname = item.name || item.label;
              if (typeof sname === "string" && sname.trim()) return sname.trim();
              return null;
            }
            if (typeof item === "string") return item.trim();
            return null;
          })
          .filter(Boolean)
      : null;

    const updatePayload = {};
    if (name) updatePayload.name = name.trim();
    if (description !== undefined) updatePayload.description = description;
    if (active !== undefined) updatePayload.active = active;

    if (normalizedStockists) {
      const idCandidates = normalizedStockists.filter((item) =>
        mongoose.Types.ObjectId.isValid(String(item)),
      );
      const nameCandidates = normalizedStockists.filter(
        (item) => !mongoose.Types.ObjectId.isValid(String(item)),
      );

      const query = {
        $or: [
          ...(idCandidates.length > 0 ? [{ _id: { $in: idCandidates } }] : []),
          ...(nameCandidates.length > 0
            ? [
                {
                  name: {
                    $in: nameCandidates.map(
                      (n) => new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
                    ),
                  },
                },
              ]
            : []),
        ],
      };

      const stockistDocs =
        idCandidates.length > 0 || nameCandidates.length > 0
          ? await Stockist.find(query).select("_id name").lean()
          : [];

      updatePayload.stockists = stockistDocs.map((s) => String(s._id));
      updatePayload.stockistNames = Array.from(
        new Set([
          ...stockistDocs.map((s) => s.name.trim()),
          ...nameCandidates, // include names that didn't match a doc
        ]),
      );
      updatePayload.stockistName = updatePayload.stockistNames[0] || "";
    }

    const company = await Company.findByIdAndUpdate(id, updatePayload, {
      new: true,
    }).lean();

    // Handle Stockist linkage updates
    if (normalizedStockists) {
      const oldStockistIds = (oldCompany.stockists || []).map(String);
      const newStockistIds = (company.stockists || []).map(String);

      const toAdd = newStockistIds.filter((sid) => !oldStockistIds.includes(sid));
      const toRemove = oldStockistIds.filter(
        (sid) => !newStockistIds.includes(sid),
      );

      if (toAdd.length > 0) {
        await Stockist.updateMany(
          { _id: { $in: toAdd } },
          { $addToSet: { companies: company._id, companyNames: company.name } },
        );
      }
      if (toRemove.length > 0) {
        await Stockist.updateMany(
          { _id: { $in: toRemove } },
          { $pull: { companies: company._id, companyNames: company.name } },
        );
      }
      // If the company name changed, update all linked stockists
      if (oldCompany.name !== company.name) {
        await Stockist.updateMany(
          { companies: company._id },
          { $set: { "companyNames.$[name]": company.name } },
          { arrayFilters: [{ name: oldCompany.name }] },
        );
      }
    }

    return res.json({ success: true, data: company });
  } catch (err) {
    console.error("updateCompany error:", err);
    return res
      .status(500)
      .json({ success: false, message: "Failed to update company" });
  }
};

