// Separate multer instance for spreadsheet imports so the existing image/PDF
// upload rules in middleware/upload.js stay untouched.
const multer = require("multer");
const path = require("path");
const fs = require("fs");

const importDir = path.join(__dirname, "..", "uploads", "imports");
if (!fs.existsSync(importDir)) fs.mkdirSync(importDir, { recursive: true });

const ALLOWED_EXT = new Set([".xlsx", ".xls", ".csv"]);
const MAX_IMPORT_FILE_BYTES = 15 * 1024 * 1024;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, importDir),
  // Server-generated name only: never trust the client's file name for a path.
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    cb(null, `import-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  },
});

const importUpload = multer({
  storage,
  limits: { fileSize: MAX_IMPORT_FILE_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (!ALLOWED_EXT.has(ext)) return cb(new Error("Unsupported file type. Use .xlsx, .xls or .csv."), false);
    return cb(null, true);
  },
});

// Turns multer/file-filter errors into the standard {success:false,message} shape.
const handleImportUploadError = (err, req, res, next) => {
  if (!err) return next();
  const message =
    err.code === "LIMIT_FILE_SIZE"
      ? `File too large. Maximum size is ${MAX_IMPORT_FILE_BYTES / 1024 / 1024}MB.`
      : err.message || "Upload failed";
  return res.status(400).json({ success: false, message });
};

module.exports = { importUpload, handleImportUploadError, importDir };
