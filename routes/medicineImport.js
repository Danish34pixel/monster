const express = require("express");
const router = express.Router();
const { authenticate, isAdmin } = require("../middleware/auth");
const { importUpload, handleImportUploadError } = require("../middleware/importUpload");
const c = require("../controllers/medicineImportController");

// Admin-only, enforced on the server for every route below.
router.use(authenticate, isAdmin);

router.get("/stockists", c.listStockists);
router.get("/stockists/:stockistId/companies", c.listCompaniesForStockist);
router.post("/stockists/:stockistId/companies", c.createCompanyForStockist);
router.get("/template", c.downloadTemplate);
router.post("/upload", importUpload.single("file"), handleImportUploadError, c.uploadAndPreview);
router.get("/", c.history);
router.get("/:id", c.getProgress);
router.get("/:id/errors.csv", c.downloadErrors);
router.post("/:id/start", c.start);
router.post("/:id/retry", c.retry);

module.exports = router;
