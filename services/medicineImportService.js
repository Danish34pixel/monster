// Bulk medicine import: parse -> validate -> classify -> batched bulkWrite.
//
// Data model reminder (existing, unchanged): a Medicine document is shared
// between stockists; `stockists[]` lists every stockist that carries it and
// `company` is a single ref. So "importing for stockist S / company C" means:
//   * medicine (C, name) does not exist  -> insert it with stockists:[S]
//   * medicine (C, name) exists          -> $addToSet S (never touches other
//                                           stockists, never overwrites price)
//   * medicine (C, name) already has S   -> duplicate, skipped
// Only EMPTY fields (price/genericName/manufacturer/category) of an existing
// medicine are filled from the sheet; non-empty values are never replaced.
const crypto = require("crypto");
const XLSX = require("xlsx");

const MAX_ROWS = 50000;
const BATCH_SIZE = 500;
const MAX_STORED_ERRORS = 20000;
const PREVIEW_ROWS = 20;
const FIELD_MAX = 120;

// ---- header handling --------------------------------------------------------

const HEADER_ALIASES = {
  name: ["medicine name", "medicinename", "name", "medicine", "product", "product name", "item", "item name"],
  genericName: ["generic name", "genericname", "generic", "salt", "composition"],
  manufacturer: ["manufacturer", "mfg", "mfr", "brand"],
  category: ["category", "type", "form", "group"],
  price: ["price", "mrp", "rate", "ptr"],
  // Pack/strength column (e.g. "125MG Inj", "SYP 60ML"): appended to the name,
  // because the same brand in different packs are different medicines.
  pack: ["pack", "packing", "strength", "unit", "size", "description", "pack size"],
};

const normHeader = (h) =>
  String(h ?? "")
    .replace(/\*/g, "")
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function buildColumnMap(headerRow) {
  const map = {};
  headerRow.forEach((cell, idx) => {
    const h = normHeader(cell);
    if (!h) return;
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (map[field] === undefined && aliases.includes(h)) map[field] = idx;
    }
  });
  return map;
}

const normalizeKey = (name) =>
  String(name ?? "").replace(/\s+/g, " ").trim().toLowerCase();

// ---- file sniffing / parsing ------------------------------------------------

const ALLOWED_EXT = new Set([".xlsx", ".xls", ".csv"]);

// Cheap content check so a renamed .exe/.png is rejected, not fed to the parser.
function sniffMatchesExtension(buf, ext) {
  if (!buf || buf.length < 4) return false;
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b; // xlsx
  const isOle = buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0; // xls
  // Exporters often save one Excel format under the other's extension, so
  // accept either binary signature for .xlsx/.xls (the parser auto-detects).
  if (ext === ".xlsx" || ext === ".xls") return isZip || isOle;
  if (ext === ".csv") {
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    return !sample.includes(0); // text: no NUL bytes
  }
  return false;
}

class ImportFileError extends Error {
  constructor(message, code = "INVALID_FILE") {
    super(message);
    this.code = code;
  }
}

// Returns { rows: [{ row, cells }], columnMap }.  `row` is the 1-based sheet row.
function parseSheet(buffer, ext) {
  if (!ALLOWED_EXT.has(ext)) throw new ImportFileError("Unsupported file type. Use .xlsx, .xls or .csv.");
  if (!sniffMatchesExtension(buffer, ext)) {
    throw new ImportFileError("File content does not match its extension.");
  }
  let wb;
  try {
    wb = XLSX.read(buffer, {
      type: "buffer",
      cellDates: false,
      cellFormula: false,
      cellHTML: false,
      sheetRows: MAX_ROWS + 5,
    });
  } catch (e) {
    throw new ImportFileError("Could not read the spreadsheet. The file may be corrupt.");
  }
  const sheetName = wb.SheetNames[0];
  if (!sheetName) throw new ImportFileError("The workbook has no sheets.");
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {
    header: 1,
    blankrows: true,
    defval: "",
    raw: true,
  });
  if (!aoa.length) throw new ImportFileError("The sheet is empty.");

  // Header = first row that contains a recognisable "name" column.
  let headerIdx = -1;
  let columnMap = {};
  for (let i = 0; i < Math.min(aoa.length, 10); i++) {
    const m = buildColumnMap(aoa[i]);
    if (m.name !== undefined) {
      headerIdx = i;
      columnMap = m;
      break;
    }
  }
  // No header row at all (plain two-column list: "NAME | PACK"): treat the
  // first column as the name and the second as the pack, from the first row.
  let headerless = false;
  if (headerIdx < 0) {
    const width = Math.max(...aoa.slice(0, 50).map((r) => (r ? r.length : 0)), 0);
    if (width < 1 || width > 3) {
      throw new ImportFileError(
        'Missing required column "Medicine Name". Download the template for the expected format.',
        "MISSING_HEADER",
      );
    }
    headerless = true;
    columnMap = width > 1 ? { name: 0, pack: 1 } : { name: 0 };
  }
  const rows = [];
  for (let i = headerless ? 0 : headerIdx + 1; i < aoa.length; i++) {
    const cells = aoa[i];
    if (!cells || cells.every((c) => String(c ?? "").trim() === "")) continue; // blank line
    rows.push({ row: i + 1, cells });
  }
  if (rows.length > MAX_ROWS) {
    throw new ImportFileError(`Too many rows (${rows.length}). The limit is ${MAX_ROWS} per import.`, "TOO_MANY_ROWS");
  }
  return { rows, columnMap, headerless };
}

// ---- validation -------------------------------------------------------------

const cellText = (v) => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());

function parsePrice(v) {
  if (v === null || v === undefined || String(v).trim() === "") return { value: undefined };
  if (typeof v === "number") {
    return Number.isFinite(v) && v >= 0 ? { value: v } : { error: "Price must be a non-negative number" };
  }
  const cleaned = String(v).replace(/[₹,\s]/g, "").replace(/^rs\.?/i, "");
  if (cleaned === "" || !/^\d+(\.\d+)?$/.test(cleaned)) {
    return { error: "Price must be a non-negative number" };
  }
  return { value: Number(cleaned) };
}

// -> { valid: [{row,name,key,genericName,manufacturer,category,price}], errors: [...], stats }
function validateRows(rows, columnMap) {
  const valid = [];
  const errors = [];
  const seen = new Map(); // key -> first row number
  let duplicateInFile = 0;
  const get = (cells, field) => (columnMap[field] === undefined ? "" : cells[columnMap[field]]);

  for (const { row, cells } of rows) {
    const baseName = cellText(get(cells, "name"));
    const pack = cellText(get(cells, "pack"));
    const name = baseName && pack ? `${baseName} ${pack}`.replace(/\s+/g, " ") : baseName;
    const fail = (code, message) => errors.push({ row, name: name.slice(0, FIELD_MAX), code, message });

    if (!name) { fail("MISSING_NAME", "Medicine name is required"); continue; }
    if (name.length < 2) { fail("NAME_TOO_SHORT", "Medicine name must be at least 2 characters"); continue; }
    if (name.length > FIELD_MAX) { fail("NAME_TOO_LONG", `Medicine name exceeds ${FIELD_MAX} characters`); continue; }

    const rec = { row, name, key: normalizeKey(name) };
    let bad = false;
    for (const f of ["genericName", "manufacturer", "category"]) {
      const t = cellText(get(cells, f));
      if (t.length > FIELD_MAX) {
        fail("FIELD_TOO_LONG", `${f} exceeds ${FIELD_MAX} characters`);
        bad = true;
        break;
      }
      if (t) rec[f] = t;
    }
    if (bad) continue;

    const p = parsePrice(get(cells, "price"));
    if (p.error) { fail("INVALID_PRICE", p.error); continue; }
    if (p.value !== undefined) rec.price = p.value;

    if (seen.has(rec.key)) {
      duplicateInFile++;
      fail("DUPLICATE_IN_FILE", `Duplicate of row ${seen.get(rec.key)} in this file`);
      continue;
    }
    seen.set(rec.key, row);
    valid.push(rec);
  }
  return {
    valid,
    errors,
    stats: {
      totalRows: rows.length,
      validRows: valid.length,
      invalidRows: errors.length - duplicateInFile,
      duplicateInFile,
    },
  };
}

// ---- classification against the database ------------------------------------

// One query for the whole company (no N+1). Map: nameKey -> existing medicine.
async function loadExistingMap(Medicine, companyId, stockistId) {
  const docs = await Medicine.find({ company: companyId })
    .select("name genericName manufacturer category price stockists")
    .lean();
  const sid = String(stockistId);
  const map = new Map();
  for (const d of docs) {
    const key = normalizeKey(d.name);
    const linked = Array.isArray(d.stockists) && d.stockists.some((s) => String(s) === sid);
    const prev = map.get(key);
    // If legacy data holds same-name twins, prefer the one already linked.
    if (prev && (prev.linked || !linked)) continue;
    map.set(key, {
      _id: d._id,
      linked,
      hasPrice: d.price !== null && d.price !== undefined,
      hasGeneric: !!d.genericName,
      hasManufacturer: !!d.manufacturer,
      hasCategory: !!d.category,
    });
  }
  return map;
}

function classify(valid, existingMap) {
  let alreadyLinked = 0, toLink = 0, toCreate = 0;
  for (const r of valid) {
    const e = existingMap.get(r.key);
    if (!e) toCreate++;
    else if (e.linked) alreadyLinked++;
    else toLink++;
  }
  return { alreadyLinked, toLink, toCreate };
}

// ---- running an import -------------------------------------------------------

const sleepTick = () => new Promise((r) => setImmediate(r));

function buildBatchOps(batch, existingMap, ctx) {
  const ops = [];
  const meta = []; // parallel to ops
  let skipped = 0;
  for (const r of batch) {
    const e = existingMap.get(r.key);
    if (!e) {
      const doc = {
        name: r.name,
        company: ctx.companyId,
        companyName: ctx.companyName,
        stockists: [ctx.stockistId],
        stockistNames: [ctx.stockistName],
        active: true,
      };
      for (const f of ["genericName", "manufacturer", "category", "price"]) {
        if (r[f] !== undefined) doc[f] = r[f];
      }
      ops.push({ insertOne: { document: doc } });
      meta.push({ type: "create", row: r.row, name: r.name });
      // Later batches can't contain this key (file is de-duplicated), but keep
      // the map truthful for any resume within the same run.
      existingMap.set(r.key, { _id: null, linked: true, hasPrice: true, hasGeneric: true, hasManufacturer: true, hasCategory: true });
    } else if (e.linked) {
      skipped++;
    } else {
      ops.push({
        updateOne: {
          filter: { _id: e._id },
          update: { $addToSet: { stockists: ctx.stockistId, stockistNames: ctx.stockistName } },
        },
      });
      meta.push({ type: "link", row: r.row, name: r.name });
      // Fill only fields that are empty today. Filter re-checks emptiness so a
      // concurrent edit is never overwritten.
      const fills = [
        ["price", e.hasPrice], ["genericName", e.hasGeneric],
        ["manufacturer", e.hasManufacturer], ["category", e.hasCategory],
      ];
      for (const [f, has] of fills) {
        if (!has && r[f] !== undefined) {
          ops.push({
            updateOne: {
              filter: { _id: e._id, [f]: { $in: [null, ""] } },
              update: { $set: { [f]: r[f] } },
            },
          });
          meta.push({ type: "fill", row: r.row, name: r.name });
        }
      }
      e.linked = true;
    }
  }
  return { ops, meta, skipped };
}

// Executes one batch. Returns { created, linked, skipped, failedRows: [errors] }.
async function writeBatch(Medicine, batch, existingMap, ctx) {
  const { ops, meta, skipped } = buildBatchOps(batch, existingMap, ctx);
  const out = { created: 0, linked: 0, skipped, failedRows: [] };
  if (!ops.length) return out;

  let failedIdx = new Map(); // op index -> message
  try {
    await Medicine.bulkWrite(ops, { ordered: false });
  } catch (err) {
    const wes = err && (err.writeErrors || err.result?.getWriteErrors?.());
    if (!Array.isArray(wes) || !wes.length) throw err; // infrastructure failure: let the job fail/resume
    for (const we of wes) {
      const idx = we.index ?? we.err?.index;
      const msg = we.errmsg || we.err?.errmsg || we.message || "Write failed";
      failedIdx.set(idx, String(msg).slice(0, 300));
    }
  }
  meta.forEach((m, i) => {
    if (failedIdx.has(i)) {
      if (m.type !== "fill") {
        out.failedRows.push({ row: m.row, name: m.name, code: "WRITE_ERROR", message: failedIdx.get(i) });
      }
      return;
    }
    if (m.type === "create") out.created++;
    else if (m.type === "link") out.linked++;
  });
  return out;
}

/**
 * Runs (or resumes) an import job. `deps` = { Medicine, Company, Stockist, MedicineImport }.
 * `loadRows` returns the validated rows for the job (re-parsed from the stored
 * file, so a resume continues from the checkpoint with identical ordering).
 */
async function runImportJob(jobId, deps, loadRows, opts = {}) {
  const { Medicine, Company, Stockist, MedicineImport } = deps;
  const batchSize = opts.batchSize || BATCH_SIZE;
  const job = await MedicineImport.findById(jobId).lean();
  if (!job) throw new Error("Import job not found");

  const ctx = {
    stockistId: job.stockist,
    stockistName: job.stockistName,
    companyId: job.company,
    companyName: job.companyName,
  };

  try {
    const valid = await loadRows(job);
    const existingMap = await loadExistingMap(Medicine, job.company, job.stockist);
    const progress = { ...(job.progress || {}) };
    let storedErrors = (job.rowErrors || []).length;
    let start = progress.processedRows || 0;

    await MedicineImport.updateOne(
      { _id: jobId },
      {
        $set: {
          status: "running",
          "progress.totalToProcess": valid.length,
          lastHeartbeat: new Date(),
          failureReason: null,
        },
      },
    );

    for (let i = start; i < valid.length; i += batchSize) {
      const batch = valid.slice(i, i + batchSize);
      const res = await writeBatch(Medicine, batch, existingMap, ctx);

      progress.processedRows = i + batch.length;
      progress.created = (progress.created || 0) + res.created;
      progress.linked = (progress.linked || 0) + res.linked;
      progress.duplicatesSkipped = (progress.duplicatesSkipped || 0) + res.skipped;
      progress.failed = (progress.failed || 0) + res.failedRows.length;

      const update = {
        $set: {
          "progress.processedRows": progress.processedRows,
          "progress.created": progress.created,
          "progress.linked": progress.linked,
          "progress.duplicatesSkipped": progress.duplicatesSkipped,
          "progress.failed": progress.failed,
          lastHeartbeat: new Date(),
        },
      };
      const room = Math.max(0, MAX_STORED_ERRORS - storedErrors);
      if (res.failedRows.length) {
        const take = res.failedRows.slice(0, room);
        if (take.length) update.$push = { rowErrors: { $each: take } };
        storedErrors += take.length;
        if (take.length < res.failedRows.length) update.$set.errorsTruncated = true;
      }
      await MedicineImport.updateOne({ _id: jobId }, update);
      await sleepTick(); // let normal API requests interleave
    }

    // Keep the stockist/company association symmetric (cheap, idempotent).
    await Company.updateOne(
      { _id: job.company },
      { $addToSet: { stockists: job.stockist, stockistNames: job.stockistName } },
    );
    await Stockist.updateOne(
      { _id: job.stockist },
      { $addToSet: { companies: job.company, companyNames: job.companyName } },
    );

    const status = progress.failed > 0 ? "completed_with_errors" : "completed";
    await MedicineImport.updateOne({ _id: jobId }, { $set: { status, finishedAt: new Date() } });
    return { status, progress };
  } catch (err) {
    await MedicineImport.updateOne(
      { _id: jobId },
      { $set: { status: "failed", failureReason: String(err && err.message ? err.message : err).slice(0, 300), finishedAt: new Date() } },
    ).catch(() => {});
    throw err;
  }
}

// ---- helpers for controllers -------------------------------------------------

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// Spreadsheet formula-injection guard for CSV downloads.
const csvCell = (v) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function errorsToCsv(errors) {
  const lines = ["Row,Medicine Name,Error Code,Message"];
  for (const e of errors) lines.push([e.row, e.name, e.code, e.message].map(csvCell).join(","));
  return lines.join("\r\n") + "\r\n";
}

const TEMPLATE_HEADERS = ["Medicine Name*", "Generic Name", "Manufacturer", "Category", "Price"];
const TEMPLATE_SAMPLE = [
  ["Paracetamol 500mg Tablet", "Paracetamol", "Sample Pharma Ltd", "Tablet", 25.5],
  ["Amoxicillin 250mg Capsule", "Amoxicillin", "Sample Pharma Ltd", "Capsule", 62],
];

function buildTemplate(format) {
  const ws = XLSX.utils.aoa_to_sheet([TEMPLATE_HEADERS, ...TEMPLATE_SAMPLE]);
  ws["!cols"] = [{ wch: 32 }, { wch: 22 }, { wch: 24 }, { wch: 16 }, { wch: 10 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Medicines");
  if (format === "csv") return Buffer.from(XLSX.utils.sheet_to_csv(ws), "utf8");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = {
  MAX_ROWS,
  BATCH_SIZE,
  PREVIEW_ROWS,
  ALLOWED_EXT,
  ImportFileError,
  normalizeKey,
  parseSheet,
  validateRows,
  loadExistingMap,
  classify,
  writeBatch,
  runImportJob,
  sha256,
  errorsToCsv,
  buildTemplate,
};
