// One-time helper: creates the Rs.100/month Razorpay plan used for stockist
// maintenance auto-debit and prints its id. Put the id in the server's .env as
// RAZORPAY_STOCKIST_PLAN_ID. Run ONCE per Razorpay account/mode (test or live):
//   node scripts/createStockistPlan.js
require("dotenv").config();
const Razorpay = require("razorpay");
const { MAINTENANCE_FEE_PAISE } = require("../config/stockistBilling");

(async () => {
  const rz = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
  const plan = await rz.plans.create({
    period: "monthly",
    interval: 1,
    item: {
      name: "Meditrap stockist monthly maintenance",
      amount: MAINTENANCE_FEE_PAISE,
      currency: "INR",
    },
  });
  console.log("Plan created. Set RAZORPAY_STOCKIST_PLAN_ID=" + plan.id);
})().catch((e) => {
  console.error("Failed:", e.error || e.message);
  process.exit(1);
});
