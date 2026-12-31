const express = require("express");
const router = express.Router();
const medicineController = require("../controllers/medicineController");
const { authenticate, isAdmin } = require("../middleware/auth");
const {
  requireInventoryWriter,
  limitStockistLinks,
} = require("../middleware/inventoryOwnership");
const { validateBody } = require("../middleware/validate");
const { medicineCreateSchema } = require("../validation/schemas");

router.get("/", medicineController.getMedicines);
router.get("/scoped", authenticate, medicineController.getScopedMedicines);
router.get("/scoped", authenticate, medicineController.getScopedMedicines);
router.post(
  "/",
  authenticate,
  isAdmin,
  validateBody(medicineCreateSchema),
  medicineController.createMedicine,
);
router.post(
  "/quick",
  authenticate,
  requireInventoryWriter,
  validateBody(medicineCreateSchema),
  limitStockistLinks,
  medicineController.createMedicineQuick,
);

module.exports = router;
