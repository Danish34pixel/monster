const path = require("path");

// Upload fields that hold identity or licence documents, photos of people,
// and import sheets.
const PRIVATE = /^(aadhar|druglicense|license|document|file-|media-|import|personalphoto|profileimage|photo)/i;

// Mounted in front of express.static for /uploads: only top-level files that
// are not identity documents are public. "~" blocks Windows short names.
function publicUploadsOnly(req, res, next) {
  let name;
  try {
    name = path.posix.normalize(`/${decodeURIComponent(req.path).replace(/\\/g, "/")}`).slice(1);
  } catch (e) {
    name = null;
  }
  if (name === null || name.includes("/") || name.includes("~") || PRIVATE.test(name)) {
    return res.status(404).json({ success: false, message: "Route not found" });
  }
  return next();
}

module.exports = { publicUploadsOnly };
