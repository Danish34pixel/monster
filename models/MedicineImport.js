const mongoose = require("mongoose");

// One document per bulk-import job (admin uploads an Excel/CSV for a
// stockist + company). Holds progress, statistics and row-level errors.
// Brand-new collection: no existing data is touched.
const RowErrorSchema = new mongoose.Schema(
  {
    row: Number, // 1-based spreadsheet row (header is row 1)
    name: String,
    code: String, // e.g. MISSING_NAME, INVALID_PRICE, DUPLICATE_IN_FILE, WRITE_ERROR
    message: String,
  },
  { _id: false },
);

const MedicineImportSchema = new mongoose.Schema(
  {
    stockist: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Stockist",
      required: true,
      index: true,
    },
    stockistName: { type: String, trim: true },
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },
    companyName: { type: String, trim: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    fileName: { type: String, trim: true },
    fileSize: Number,
    fileHash: { type: String, index: true },
    storedFile: { type: String }, // basename inside uploads/imports (removed when finished)
    status: {
      type: String,
      enum: ["previewed", "running", "completed", "completed_with_errors", "failed"],
      default: "previewed",
      index: true,
    },
    // Filled by the upload/validate step.
    preview: {
      totalRows: { type: Number, default: 0 },
      validRows: { type: Number, default: 0 },
      invalidRows: { type: Number, default: 0 },
      duplicateInFile: { type: Number, default: 0 },
      alreadyLinked: { type: Number, default: 0 }, // already in this stockist+company
      toCreate: { type: Number, default: 0 },
      toLink: { type: Number, default: 0 }, // medicine exists, will be linked to stockist
    },
    // Live progress / final result.
    progress: {
      processedRows: { type: Number, default: 0 }, // checkpoint (index into valid rows)
      totalToProcess: { type: Number, default: 0 },
      created: { type: Number, default: 0 },
      linked: { type: Number, default: 0 },
      duplicatesSkipped: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
    },
    rowErrors: { type: [RowErrorSchema], default: [] },
    errorsTruncated: { type: Boolean, default: false },
    attempts: { type: Number, default: 0 },
    startedAt: Date,
    finishedAt: Date,
    lastHeartbeat: Date,
    failureReason: String,
  },
  { strict: true, timestamps: true },
);

MedicineImportSchema.index({ createdAt: -1 });

module.exports = mongoose.model("MedicineImport", MedicineImportSchema);
