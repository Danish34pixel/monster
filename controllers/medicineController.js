const mongoose = require("mongoose");
const pagination = require("../utils/pagination");
const Medicine = require("../models/Medicine");
const Company = require("../models/Company");
const Stockist = require("../models/Stockist");
const { describeError } = require("../utils/safeLog");

exports.getMedicines = async (req, res) => {
  try {
    let { page = 1, limit = 10, stockist: stockistId } = req.query;
    page = Number.parseInt(page, 10) || 1;
    limit = Math.min(1000, Number.parseInt(limit, 10) || 10);

    // See the matching company endpoint: querying the global first page made
    // stockist-linked medicines disappear once more than 10 records existed.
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

    if (req.query.q !== undefined) {
      const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (!query || query.length > 120) {
        return res.status(400).json({ success: false, message: "Invalid medicine name" });
      }
      const pattern = escapeRegex(query);
      filter.name = new RegExp(req.query.exact === "true" ? "^" + pattern + "$" : pattern, "i");
      filter.active = { $ne: false };
    }

    let matchedCompanyId;
    if (req.query.companyName !== undefined) {
      const name = typeof req.query.companyName === "string" ? req.query.companyName.trim() : "";
      if (!name || name.length > 120) {
        return res.status(400).json({ success: false, message: "Invalid company name" });
      }
      const exactName = new RegExp("^" + escapeRegex(name) + "$", "i");
      const company = await Company.findOne({ name: exactName }).select("_id").lean();
      filter.active = { $ne: false };
      filter.$or = [{ company: null, companyName: exactName }];
      matchedCompanyId = company?._id || null;
      if (company) filter.$or.push({ company: matchedCompanyId });
    }

    const totalMedicines = await Medicine.countDocuments(filter);
    const data = await Medicine.find(filter)
      .select(
        "name genericName manufacturer price category company companyName stockists stockistNames active createdAt updatedAt",
      )
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    return res.json({
      success: true,
      matchedCompanyId,
      currentPage: page,
      totalPages: Math.ceil(totalMedicines / limit),
      totalMedicines,
      count: data.length,
      data,
    });
  } catch (err) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch medicines" });
  }
};

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isObjectId = (v) => /^[a-f\d]{24}$/i.test(String(v || ""));

// GET /api/medicine/scoped  - paginated, server-side search/filter listing.
//   ?company=<id>&stockist=<id>&q=<text>&category=<text>&page=1&limit=30&facets=1
// A logged-in stockist (or their staff) is ALWAYS limited to their own
// inventory; asking for another stockist's inventory is a 403. Admins may pass
// any stockist. Other roles see the same public catalogue as GET /api/medicine.
exports.getScopedMedicines = async (req, res) => {
  try {
    const role = req.user && req.user.role;
    const ownStockistId =
      role === "stockist"
        ? String(req.user._id)
        : role === "staff" && req.user.stockist
          ? String(req.user.stockist)
          : null;
    const requested = req.query.stockist ? String(req.query.stockist) : null;
    if (requested && !isObjectId(requested)) {
      return res.status(400).json({ success: false, message: "Invalid stockist" });
    }
    if (ownStockistId && requested && requested !== ownStockistId) {
      return res
        .status(403)
        .json({ success: false, message: "You can only view your own inventory." });
    }
    const scopeStockist = ownStockistId || requested;

    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 30));
    const filter = { active: { $ne: false } };
    if (scopeStockist) filter.stockists = scopeStockist;
    if (req.query.company) {
      if (!isObjectId(req.query.company)) {
        return res.status(400).json({ success: false, message: "Invalid company" });
      }
      filter.company = String(req.query.company);
    }
    const category = String(req.query.category || "").trim().slice(0, 60);
    if (category) filter.category = new RegExp("^" + escapeRegex(category) + "$", "i");
    const q = String(req.query.q || "").trim().slice(0, 60);
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [{ name: rx }, { genericName: rx }];
    }

    const [total, data] = await Promise.all([
      Medicine.countDocuments(filter),
      Medicine.find(filter)
        .select("name genericName manufacturer price category company companyName active")
        .sort({ name: 1, _id: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);
    const out = {
      success: true,
      currentPage: page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasMore: page * limit < total,
      count: data.length,
      data,
    };
    if (String(req.query.facets) === "1") {
      const scope = { ...filter };
      delete scope.$or;
      delete scope.category;
      out.categories = (await Medicine.distinct("category", scope)).filter(Boolean).sort();
    }
    return res.json(out);
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch medicines" });
  }
};

async function buildMedicinePayload(body = {}, currentUser = null) {
  const payload = {
    name: body.name,
    genericName: body.genericName,
    manufacturer: body.manufacturer,
    price: body.price,
    category: body.category,
    active: typeof body.active === "boolean" ? body.active : true,
    stockists: [],
    stockistNames: [],
    companyName: undefined,
  };

  const stockistInputs = body.stockists || body.stockistIds || [];
  const stockistIdCandidates = new Set();
  const stockistNameCandidates = new Set();

  const normalizeStockistInput = (stockist) => {
    if (typeof stockist === "string") {
      const trimmed = stockist.trim();
      if (!trimmed) return;
      if (mongoose.Types.ObjectId.isValid(trimmed)) {
        stockistIdCandidates.add(trimmed);
      } else {
        stockistNameCandidates.add(trimmed);
      }
      return;
    }

    if (stockist && typeof stockist === "object") {
      const id = stockist._id || stockist.id || stockist.value;
      const name = stockist.name || stockist.label;
      if (id && mongoose.Types.ObjectId.isValid(String(id))) {
        stockistIdCandidates.add(String(id));
      }
      if (typeof name === "string" && name.trim()) {
        stockistNameCandidates.add(name.trim());
      }
    }
  };

  if (Array.isArray(stockistInputs)) {
    stockistInputs.forEach(normalizeStockistInput);
  } else {
    normalizeStockistInput(stockistInputs);
  }

  const resolvedStockistNames = new Set();
  if (stockistIdCandidates.size > 0) {
    const stockistDocs = await Stockist.find({
      _id: { $in: Array.from(stockistIdCandidates) },
    })
      .select("name")
      .lean();
    stockistDocs.forEach((doc) => {
      if (doc?.name) {
        resolvedStockistNames.add(doc.name);
      }
    });
  }

  if (stockistNameCandidates.size > 0) {
    const stockistDocs = await Stockist.find({
      name: { $in: Array.from(stockistNameCandidates) },
    })
      .select("_id name")
      .lean();
    stockistDocs.forEach((doc) => {
      if (doc?._id) {
        stockistIdCandidates.add(String(doc._id));
      }
      if (doc?.name) {
        resolvedStockistNames.add(doc.name);
      }
    });
    Array.from(stockistNameCandidates).forEach((name) => {
      if (![...resolvedStockistNames].includes(name)) {
        resolvedStockistNames.add(name);
      }
    });
  }

  payload.stockists = Array.from(stockistIdCandidates);
  payload.stockistNames = Array.from(resolvedStockistNames);

  if (
    currentUser &&
    currentUser.role === "stockist" &&
    mongoose.Types.ObjectId.isValid(String(currentUser._id))
  ) {
    const creatorId = String(currentUser._id);
    if (!payload.stockists.includes(creatorId)) {
      payload.stockists.push(creatorId);
    }
    const creatorName =
      typeof currentUser.name === "string" && currentUser.name.trim()
        ? currentUser.name.trim()
        : typeof currentUser.title === "string" && currentUser.title.trim()
          ? currentUser.title.trim()
          : null;
    if (creatorName && !payload.stockistNames.includes(creatorName)) {
      payload.stockistNames.push(creatorName);
    }
  }

  let companyInput = body.company;
  let companyId = null;
  let companyName = null;

  if (companyInput && typeof companyInput === "object") {
    companyId = companyInput._id || companyInput.id || companyInput.value;
    companyName = companyInput.name || companyInput.label;
  } else if (typeof companyInput === "string") {
    const trimmed = companyInput.trim();
    if (trimmed) companyId = trimmed;
  }

  if (companyId && mongoose.Types.ObjectId.isValid(String(companyId))) {
    payload.company = String(companyId);
    if (!companyName) {
      const company = await Company.findById(companyId).select("name").lean();
      if (company?.name) {
        companyName = company.name;
      }
    }
  } else if (typeof companyId === "string" && companyId.trim()) {
    const companyNameFromString = companyId.trim();
    const regexSafe = companyNameFromString.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&",
    );
    const company = await Company.findOne({
      name: { $regex: new RegExp(`^${regexSafe}$`, "i") },
    })
      .select("_id name")
      .lean();
    if (company) {
      payload.company = String(company._id);
      companyName = company.name;
    } else {
      companyName = companyNameFromString;
    }
  }

  if (typeof companyName === "string" && companyName.trim()) {
    payload.companyName = companyName.trim();
  }

  return payload;
}

async function handleMedicineCreate(req, res) {
  try {
    const payload = await buildMedicinePayload(req.body || {}, req.user);
    let medicine = await Medicine.create(payload);

    // Ensure persistent name fields are populated from referenced records.
    const updateFields = {};

    if (!medicine.companyName && medicine.company) {
      const company = await Company.findById(medicine.company)
        .select("name")
        .lean();
      if (company?.name) {
        updateFields.companyName = company.name;
      }
    }

    if (
      Array.isArray(medicine.stockists) &&
      medicine.stockists.length > 0 &&
      (!Array.isArray(medicine.stockistNames) ||
        medicine.stockistNames.length < medicine.stockists.length)
    ) {
      const stockistDocs = await Stockist.find({
        _id: { $in: medicine.stockists },
      })
        .select("name")
        .lean();
      const resolvedNames = new Set(
        Array.isArray(medicine.stockistNames) ? medicine.stockistNames : [],
      );
      stockistDocs.forEach((doc) => {
        if (doc?.name) resolvedNames.add(doc.name);
      });
      if (resolvedNames.size > 0) {
        updateFields.stockistNames = Array.from(resolvedNames);
      }
    }

    if (Object.keys(updateFields).length > 0) {
      medicine = await Medicine.findByIdAndUpdate(medicine._id, updateFields, {
        new: true,
      });
    }

    const updatedStockistIds = new Set();

    // Link to stockists provided in the payload
    if (Array.isArray(payload.stockists) && payload.stockists.length > 0) {
      for (const sid of payload.stockists) {
        try {
          await Stockist.findByIdAndUpdate(
            sid,
            {
              $addToSet: {
                medicines: medicine.name,
                companies: medicine.company,
                companyNames: medicine.companyName,
              },
            },
            { new: true },
          );
          updatedStockistIds.add(String(sid));
        } catch (err) {
          console.error(
            `Failed to link medicine to stockist ${sid}:`,
            err.message,
          );
        }
      }
    }

    // Link to stockist if the creator is a stockist and not already included
    if (
      req.user &&
      req.user.role === "stockist" &&
      !updatedStockistIds.has(String(req.user._id))
    ) {
      try {
        await Stockist.findByIdAndUpdate(
          req.user._id,
          {
            $addToSet: {
              medicines: medicine.name,
              companies: medicine.company,
              companyNames: medicine.companyName,
            },
          },
          { new: true },
        );
        updatedStockistIds.add(String(req.user._id));
      } catch (err) {
        console.error(
          `Failed to link medicine to creator stockist ${req.user._id}:`,
          err.message,
        );
      }
    }

    return res.status(201).json({
      success: true,
      data: {
        _id: medicine._id,
        name: medicine.name,
        genericName: medicine.genericName,
        manufacturer: medicine.manufacturer,
        price: medicine.price,
        category: medicine.category,
        company: medicine.company,
        companyName: medicine.companyName,
        stockists: medicine.stockists,
        stockistNames: medicine.stockistNames,
      },
      linkedCount: updatedStockistIds.size,
    });
  } catch (err) {
    console.error("medicine create error:", describeError(err));
    return res.status(500).json({
      success: false,
      message: "Failed to create medicine",
    });
  }
}

exports.createMedicineQuick = handleMedicineCreate;
exports.createMedicine = handleMedicineCreate;
