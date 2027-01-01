const { z } = require("zod");

// Keep the short messages the apps already show. A message given on a rule
// still wins over these.
z.config({
  customError: (issue) => {
    if (issue.code === "invalid_type" && issue.input === undefined) return "Required";
    if (issue.code === "invalid_format" && issue.format === "email") return "Invalid email";
    return undefined;
  },
});

const email = z.string().trim().email();
const password = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password is too long");

const signupSchema = z.object({
  medicalName: z.string().trim().min(2).max(100),
  ownerName: z.string().trim().min(2).max(50),
  address: z.string().trim().min(5).max(200),
  email,
  contactNo: z.string().trim().min(7).max(20),
  drugLicenseNo: z.string().trim().min(4).max(40),
  password,
  drugLicenseImage: z
    .string()
    .trim()
    .url("drugLicenseImage must be a valid URL")
    .regex(/^https?:\/\//i, "drugLicenseImage must be a web address")
    .optional(),
});

const loginSchema = z.object({
  email,
  password,
  role: z.enum(["stockist", "medicalOwner", "purchaser", "staff"]),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(20),
});

const forgotPasswordSchema = z.object({ email });

const resetPasswordSchema = z.object({
  token: z.string().min(20),
  email,
  newPassword: password,
});

// Body shape for POST /api/auth/reset-password/:token — the token itself
// travels in the URL param, so only the new password pair is validated here.
const resetPasswordTokenBodySchema = z
  .object({
    password,
    confirmPassword: password,
  })
  .refine((v) => v.password === v.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  });

const updateProfileSchema = z
  .object({
    medicalName: z.string().trim().min(2).max(100).optional(),
    ownerName: z.string().trim().min(2).max(50).optional(),
    address: z.string().trim().min(5).max(200).optional(),
    contactNo: z.string().trim().min(7).max(20).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "At least one profile field is required",
  });

const purchaserSignupSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  email,
  password,
  address: z.string().trim().min(5).max(200),
  contactNo: z.string().trim().min(7).max(20),
});

const purchaserCreateSchema = purchaserSignupSchema;

const staffCreateSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  contact: z.string().trim().min(7).max(20),
  email: email.optional(),
  address: z.string().trim().max(200).optional(),
  // An empty field means "no password", as before.
  password: z.preprocess((v) => (v === "" ? undefined : v), password.optional()),
  currentWorkingPlace: z.string().trim().max(200).optional(),
  isFresher: z.union([z.boolean(), z.string()]).optional(),
  stockist: z.string().trim().optional(),
  workForType: z.enum(["stockist", "medical"]).optional(),
  workForId: z.string().trim().optional(),
  workForName: z.string().trim().min(2).max(120).optional(),
});

const stockistReferenceSchema = z.union([
  z.string().trim().min(1),
  z
    .object({
      _id: z.string().trim().min(1).optional(),
      id: z.string().trim().min(1).optional(),
      value: z.string().trim().min(1).optional(),
      name: z.string().trim().min(1).optional(),
      label: z.string().trim().min(1).optional(),
    })
    .refine((obj) => obj._id || obj.id || obj.value || obj.name || obj.label, {
      message: "Stockist object must contain _id, id, value, name, or label",
    }),
]);

// Length is rejected BEFORE the elements are looked at, so an oversized list
// costs nothing to refuse.
const MAX_LIST_ITEMS = 1000;
const boundedArray = (item) =>
  z
    .custom((value) => !Array.isArray(value) || value.length <= MAX_LIST_ITEMS, {
      message: `At most ${MAX_LIST_ITEMS} items are allowed`,
    })
    .pipe(z.array(item));

const companyCreateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).optional(),
  active: z.boolean().optional(),
  stockists: boundedArray(stockistReferenceSchema).optional(),
  stockistNames: boundedArray(z.string()).optional(),
});

const companyReferenceSchema = z.union([
  z.string().trim().min(1),
  z
    .object({
      _id: z.string().trim().min(1).optional(),
      id: z.string().trim().min(1).optional(),
      value: z.string().trim().min(1).optional(),
      name: z.string().trim().min(1).optional(),
      label: z.string().trim().min(1).optional(),
    })
    .refine((obj) => obj._id || obj.id || obj.value || obj.name || obj.label, {
      message: "Company object must contain _id, id, value, name, or label",
    }),
]);

const medicineCreateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  genericName: z.string().trim().max(120).optional(),
  manufacturer: z.string().trim().max(120).optional(),
  price: z.preprocess((val) => {
    if (typeof val === "string") {
      const num = Number(val.trim());
      return Number.isFinite(num) ? num : val;
    }
    return val;
  }, z.number().nonnegative().optional()),
  category: z.string().trim().max(120).optional(),
  company: companyReferenceSchema.optional(),
  stockists: boundedArray(stockistReferenceSchema).optional(),
  stockistIds: boundedArray(stockistReferenceSchema).optional(),
});

const stockistCreateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  contactPerson: z.string().trim().max(120).optional(),
  phone: z.string().trim().min(7).max(20),
  email: email.optional(),
  password: password.optional(),
  licenseNumber: z.string().trim().max(60).optional(),
});

module.exports = {
  signupSchema,
  loginSchema,
  refreshSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  resetPasswordTokenBodySchema,
  updateProfileSchema,
  purchaserSignupSchema,
  purchaserCreateSchema,
  staffCreateSchema,
  companyCreateSchema,
  medicineCreateSchema,
  stockistCreateSchema,
};
