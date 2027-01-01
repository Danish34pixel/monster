const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

// Stockist images: JPEG, PNG or WebP up to 5 MB. The content must be what the
// extension says. Nothing is kept on disk after the response.
const TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
const MAX_BYTES = 5 * 1024 * 1024;
const REFUSED = "Only JPG, PNG or WebP images are allowed.";

const uploadDir = path.join(__dirname, "..", "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const parser = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    // Nothing from the client's file name except an allowlisted extension.
    filename: (req, file, cb) =>
      cb(null, `${file.fieldname}-${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname).toLowerCase()}`),
  }),
  fileFilter: (req, file, cb) => {
    const expected = TYPES[path.extname(file.originalname || "").toLowerCase()];
    if (!expected || !Object.values(TYPES).includes(file.mimetype)) return cb(new Error(REFUSED), false);
    return cb(null, true);
  },
  limits: { fileSize: MAX_BYTES, files: 2 },
});

const filesOf = (req) => [req.file, ...Object.values(req.files || {}).flat()].filter(Boolean);
const removeAll = (req) => filesOf(req).forEach((f) => fs.unlink(f.path, () => {}));
const reject = (res, message) => res.status(400).json({ success: false, message });

let fileType;
async function contentMatches(file) {
  fileType ||= import("file-type"); // ESM only
  const detected = await (await fileType).fileTypeFromFile(file.path);
  return Boolean(detected) && detected.mime === TYPES[path.extname(file.path)];
}

// stockistImages("profileImage", "drugLicenseImage"), or one name for req.file.
function stockistImages(...fields) {
  const parse =
    fields.length === 1 ? parser.single(fields[0]) : parser.fields(fields.map((name) => ({ name, maxCount: 1 })));
  return (req, res, next) =>
    parse(req, res, async (error) => {
      // multer removes its own files when it fails.
      if (error) {
        return reject(res, error.code === "LIMIT_FILE_SIZE" ? "File too large. Maximum size is 5MB." : error.code ? `Upload error: ${error.message}` : REFUSED);
      }
      res.on("close", () => removeAll(req));
      try {
        for (const file of filesOf(req)) {
          if (!(await contentMatches(file))) return reject(res, REFUSED);
        }
        return next();
      } catch (e) {
        return next(e);
      }
    });
}

// Per account when signed in, otherwise per address. Admins create many
// stockists, so they are exempt.
const uploadLimiter = () =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.STOCKIST_UPLOAD_RATE_LIMIT_MAX || 20),
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.user?.role === "admin",
    keyGenerator: (req) => (req.user ? String(req.user._id) : ipKeyGenerator(req.ip)),
    handler: (req, res) =>
      res.status(429).json({ success: false, message: "Too many uploads. Please try again later." }),
  });

module.exports = { stockistImages, uploadLimiter };
