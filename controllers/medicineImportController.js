const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const Stockist = require("../models/Stockist");
const Company = require("../models/Company");
const Medicine = require("../models/Medicine");
const MedicineImport = require("../models/MedicineImport");
const svc = require("../services/medicineImportService");
const { importDir } = require("../middleware/importUpload");

const deps = { Medicine, Company, Stockist, MedicineImport };
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || "")) && String(v).length === 24;
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const clampInt = (v, d, min, max) => Math.min(max, Math.max(min, Number.parseInt(v, 10) || d));
const fail = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });

const filePathOf = (job) => (job.storedFile ? path.join(importDir, path.basename(job.storedFile)) : null);
const removeFile = (p) => { try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {} };

// Verifies both records exist and makes sure the stockist<->company link exists
// on both sides (adds this stockist to the company; never removes any other).
async function resolveStockistAndCompany(stockistId, companyId) {
  if (!isId(stockistId)) return { error: [400, "Invalid stockist"] };
  if (!isId(companyId)) return { error: [400, "Invalid company"] };
  const [stockist, company] = await Promise.all([
    Stockist.findById(stockistId).select("name phone email licenseNumber companies status").lean(),
    Company.findById(companyId).select("name stockists active").lean(),
  ]);
  if (!stockist) return { error: [404, "Stockist not found"] };
  if (!company) return { error: [404, "Company not found"] };
  const sid = String(stockist._id);
  const cid = String(company._id);
  const companySide = (company.stockists || []).some((s) => String(s) === sid);
  const stockistSide = (stockist.companies || []).some((c) => String(c) === cid);
  // A company may be supplied by many stockists, so an admin picking a company
  // for this stockist links it (adds this stockist; others are untouched).
  if (!companySide) await Company.updateOne({ _id: company._id }, { $addToSet: { stockists: stockist._id, stockistNames: stockist.name } });
  if (!stockistSide) await Stockist.updateOne({ _id: stockist._id }, { $addToSet: { companies: company._id, companyNames: company.name } });
  return { stockist, company };
}

exports.listStockists = async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 60);
    const limit = clampInt(req.query.limit, 30, 1, 100);
    const filter = { status: { $ne: "declined" } };
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [{ name: rx }, { phone: rx }, { email: rx }, { licenseNumber: rx }, { contactPerson: rx }];
    }
    const data = await Stockist.find(filter)
      .select("name phone email licenseNumber contactPerson status address.city")
      .sort({ name: 1 })
      .limit(limit)
      .lean();
    return res.json({ success: true, count: data.length, data });
  } catch (err) {
    return fail(res, 500, "Failed to fetch stockists");
  }
};

// All companies (searchable). Ones already linked to this stockist come first
// and are flagged linked:true; picking an unlinked one links it on import.
exports.listCompaniesForStockist = async (req, res) => {
  try {
    const { stockistId } = req.params;
    if (!isId(stockistId)) return fail(res, 400, "Invalid stockist");
    const q = String(req.query.q || "").trim().slice(0, 60);
    const limit = clampInt(req.query.limit, 50, 1, 200);
    const stockist = await Stockist.findById(stockistId).select("companies").lean();
    if (!stockist) return fail(res, 404, "Stockist not found");
    const nameFilter = q ? { name: new RegExp(escapeRegex(q), "i") } : {};
    const linkedOr = [{ stockists: stockist._id }];
    if (stockist.companies?.length) linkedOr.push({ _id: { $in: stockist.companies } });
    const linked = await Company.find({ ...nameFilter, $or: linkedOr })
      .select("name description active").sort({ name: 1 }).limit(limit).lean();
    let others = [];
    if (linked.length < limit) {
      others = await Company.find({ ...nameFilter, _id: { $nin: linked.map((c) => c._id) }, $nor: linkedOr })
        .select("name description active").sort({ name: 1 }).limit(limit - linked.length).lean();
    }
    const data = [
      ...linked.map((c) => ({ ...c, linked: true })),
      ...others.map((c) => ({ ...c, linked: false })),
    ];
    return res.json({ success: true, count: data.length, data });
  } catch (err) {
    return fail(res, 500, "Failed to fetch companies");
  }
};

// Create a company for the stockist, or link the stockist to the existing
// company of that name (company names are globally unique).
exports.createCompanyForStockist = async (req, res) => {
  try {
    const { stockistId } = req.params;
    if (!isId(stockistId)) return fail(res, 400, "Invalid stockist");
    const name = String(req.body?.name || "").replace(/\s+/g, " ").trim();
    if (name.length < 2 || name.length > 120) return fail(res, 400, "Company name must be 2-120 characters");
    const stockist = await Stockist.findById(stockistId).select("name").lean();
    if (!stockist) return fail(res, 404, "Stockist not found");

    const findExisting = () => Company.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, "i") });
    let company = await findExisting();
    let created = false;
    if (!company) {
      try {
        company = await Company.create({
          name,
          description: String(req.body?.description || "").slice(0, 500),
          active: true,
          stockists: [stockist._id],
          stockistNames: [stockist.name],
          stockistName: stockist.name,
        });
        created = true;
      } catch (e) {
        if (e && e.code === 11000) company = await findExisting(); // lost a race
        else throw e;
      }
    }
    if (!company) return fail(res, 500, "Failed to create company");
    await Company.updateOne({ _id: company._id }, { $addToSet: { stockists: stockist._id, stockistNames: stockist.name } });
    await Stockist.updateOne({ _id: stockist._id }, { $addToSet: { companies: company._id, companyNames: company.name } });
    return res.status(created ? 201 : 200).json({
      success: true,
      created,
      linkedExisting: !created,
      data: { _id: company._id, name: company.name },
    });
  } catch (err) {
    return fail(res, 500, "Failed to create company");
  }
};

exports.downloadTemplate = (req, res) => {
  const format = String(req.query.format || "xlsx").toLowerCase() === "csv" ? "csv" : "xlsx";
  const buf = svc.buildTemplate(format);
  res.setHeader(
    "Content-Type",
    format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  res.setHeader("Content-Disposition", `attachment; filename="medicine-import-template.${format}"`);
  return res.send(buf);
};

// Parse + validate + classify. Nothing is written to Medicine here.
exports.uploadAndPreview = async (req, res) => {
  const file = req.file;
  const cleanup = () => removeFile(file && file.path);
  try {
    if (!file) return fail(res, 400, "No file uploaded (field name: file)");
    const { stockistId, companyId } = req.body || {};
    const resolved = await resolveStockistAndCompany(stockistId, companyId);
    if (resolved.error) { cleanup(); return fail(res, resolved.error[0], resolved.error[1]); }
    const { stockist, company } = resolved;

    const buffer = fs.readFileSync(file.path);
    const ext = path.extname(file.originalname || "").toLowerCase();
    let parsed;
    try {
      parsed = svc.parseSheet(buffer, ext);
    } catch (e) {
      cleanup();
      if (e instanceof svc.ImportFileError) return fail(res, 400, e.message, { code: e.code });
      throw e;
    }
    const { valid, errors, stats } = svc.validateRows(parsed.rows, parsed.columnMap);
    if (!stats.totalRows) { cleanup(); return fail(res, 400, "The file contains no data rows."); }

    const existing = await svc.loadExistingMap(Medicine, company._id, stockist._id);
    const cls = svc.classify(valid, existing);

    const job = await MedicineImport.create({
      stockist: stockist._id,
      stockistName: stockist.name,
      company: company._id,
      companyName: company.name,
      createdBy: req.user._id,
      fileName: String(file.originalname || "").slice(0, 200),
      fileSize: file.size,
      fileHash: svc.sha256(buffer),
      storedFile: path.basename(file.path),
      status: "previewed",
      preview: { ...stats, ...cls },
      progress: { totalToProcess: valid.length },
      rowErrors: errors.slice(0, 20000),
      errorsTruncated: errors.length > 20000,
    });

    return res.status(201).json({
      success: true,
      data: {
        importId: job._id,
        stockist: { _id: stockist._id, name: stockist.name },
        company: { _id: company._id, name: company.name },
        summary: {
          totalRows: stats.totalRows,
          validRecords: stats.validRows,
          invalidRecords: stats.invalidRows,
          duplicateRecords: stats.duplicateInFile + cls.alreadyLinked,
          duplicatesInFile: stats.duplicateInFile,
          alreadyInInventory: cls.alreadyLinked,
          willCreate: cls.toCreate,
          willLinkExisting: cls.toLink,
        },
        notice: parsed.headerless
          ? "No header row found: column 1 was used as the medicine name and column 2 (pack/strength) was appended to it."
          : undefined,
        records: valid.slice(0, svc.PREVIEW_ROWS).map(({ key, ...r }) => r),
        errors: errors.slice(0, 50),
      },
    });
  } catch (err) {
    cleanup();
    console.error("medicine import preview error:", err && err.message);
    return fail(res, 500, "Failed to process the uploaded file");
  }
};

async function loadRowsForJob(job) {
  const p = filePathOf(job);
  if (!p || !fs.existsSync(p)) throw new Error("Uploaded file is no longer available. Please upload again.");
  const buf = fs.readFileSync(p);
  if (svc.sha256(buf) !== job.fileHash) throw new Error("Uploaded file changed since preview.");
  const parsed = svc.parseSheet(buf, path.extname(p).toLowerCase());
  return svc.validateRows(parsed.rows, parsed.columnMap).valid;
}

const STALE_MS = 2 * 60 * 1000;

function launch(jobId) {
  // Fire-and-forget on this process; each batch awaits Mongo, so the event
  // loop keeps serving other requests. Progress is persisted every batch.
  setImmediate(async () => {
    try {
      const r = await svc.runImportJob(jobId, deps, loadRowsForJob);
      if (r.status === "completed" || r.status === "completed_with_errors") {
        const j = await MedicineImport.findById(jobId).select("storedFile").lean();
        removeFile(filePathOf(j || {}));
        await MedicineImport.updateOne({ _id: jobId }, { $unset: { storedFile: 1 } });
      }
    } catch (e) {
      console.error(`medicine import ${jobId} failed:`, e && e.message);
    }
  });
}

// Atomically claim the job so a double-click/retry can't run it twice.
async function claim(jobId, allowedStatuses) {
  const staleBefore = new Date(Date.now() - STALE_MS);
  return MedicineImport.findOneAndUpdate(
    {
      _id: jobId,
      $or: [
        { status: { $in: allowedStatuses } },
        { status: "running", lastHeartbeat: { $lt: staleBefore } }, // crashed worker
      ],
    },
    { $set: { status: "running", startedAt: new Date(), lastHeartbeat: new Date() }, $inc: { attempts: 1 } },
    { returnDocument: "after" },
  ).lean();
}

async function startOrRetry(req, res, allowed) {
  const { id } = req.params;
  if (!isId(id)) return fail(res, 400, "Invalid import id");
  const existing = await MedicineImport.findById(id).select("status company").lean();
  if (!existing) return fail(res, 404, "Import not found");
  if (existing.status === "running") {
    // Idempotent: a repeat request while running just reports it.
    const fresh = await MedicineImport.findOne({ _id: id, lastHeartbeat: { $gte: new Date(Date.now() - STALE_MS) } }).select("_id").lean();
    if (fresh) return res.status(202).json({ success: true, data: { importId: id, status: "running" } });
  }
  if (existing.status === "completed" || existing.status === "completed_with_errors") {
    return res.json({ success: true, data: { importId: id, status: existing.status } });
  }
  const busy = await MedicineImport.exists({ company: existing.company, status: "running", _id: { $ne: id }, lastHeartbeat: { $gte: new Date(Date.now() - STALE_MS) } });
  if (busy) return fail(res, 409, "Another import for this company is already running.");
  const job = await claim(id, allowed);
  if (!job) return fail(res, 409, "Import cannot be started in its current state.");
  launch(job._id);
  return res.status(202).json({ success: true, data: { importId: job._id, status: "running" } });
}

exports.start = (req, res) =>
  startOrRetry(req, res, ["previewed"]).catch(() => fail(res, 500, "Failed to start import"));
exports.retry = (req, res) =>
  startOrRetry(req, res, ["previewed", "failed"]).catch(() => fail(res, 500, "Failed to retry import"));

const publicJob = (j) => ({
  importId: j._id,
  status: j.status,
  stockist: { _id: j.stockist, name: j.stockistName },
  company: { _id: j.company, name: j.companyName },
  fileName: j.fileName,
  preview: j.preview,
  progress: {
    ...j.progress,
    percent: j.progress?.totalToProcess ? Math.min(100, Math.round((j.progress.processedRows / j.progress.totalToProcess) * 100)) : (j.status === "completed" ? 100 : 0),
  },
  result: {
    imported: (j.progress?.created || 0) + (j.progress?.linked || 0),
    created: j.progress?.created || 0,
    linkedExisting: j.progress?.linked || 0,
    duplicatesSkipped: (j.progress?.duplicatesSkipped || 0) + (j.preview?.duplicateInFile || 0),
    failed: (j.progress?.failed || 0) + (j.preview?.invalidRows || 0),
  },
  errorCount: (j.rowErrors || []).length,
  errorsTruncated: !!j.errorsTruncated,
  failureReason: j.failureReason || undefined,
  attempts: j.attempts,
  startedAt: j.startedAt,
  finishedAt: j.finishedAt,
  createdAt: j.createdAt,
});

exports.getProgress = async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid import id");
    const j = await MedicineImport.findById(req.params.id).lean();
    if (!j) return fail(res, 404, "Import not found");
    return res.json({ success: true, data: { ...publicJob(j), errors: (j.rowErrors || []).slice(0, 20) } });
  } catch (err) {
    return fail(res, 500, "Failed to fetch import");
  }
};

exports.downloadErrors = async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid import id");
    const j = await MedicineImport.findById(req.params.id).select("rowErrors fileName").lean();
    if (!j) return fail(res, 404, "Import not found");
    const sorted = [...(j.rowErrors || [])].sort((a, b) => (a.row || 0) - (b.row || 0));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="import-errors-${j._id}.csv"`);
    return res.send(svc.errorsToCsv(sorted));
  } catch (err) {
    return fail(res, 500, "Failed to build error report");
  }
};

exports.history = async (req, res) => {
  try {
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    const filter = {};
    if (isId(req.query.stockist)) filter.stockist = req.query.stockist;
    const [total, rows] = await Promise.all([
      MedicineImport.countDocuments(filter),
      MedicineImport.find(filter)
        .select("-rowErrors")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);
    return res.json({
      success: true,
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      total,
      data: rows.map((j) => ({ ...publicJob({ ...j, rowErrors: [] }), errorCount: (j.progress?.failed || 0) + (j.preview?.invalidRows || 0) + (j.preview?.duplicateInFile || 0) })),
    });
  } catch (err) {
    return fail(res, 500, "Failed to fetch import history");
  }
};

exports._internals = { resolveStockistAndCompany, publicJob };
