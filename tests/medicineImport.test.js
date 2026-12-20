// Run: node --test tests/medicineImport.test.js
// Bulk medicine import: parsing, validation, duplicate detection, batching
// (incl. 20,000 rows), retry safety, partial failures, authorization and
// stockist data isolation.
// No database or network: Mongo models are replaced by in-memory fakes, so
// timings measure the application code (parse/validate/classify/op-building),
// NOT MongoDB write throughput.
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(40);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "r".repeat(40);

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const XLSX = require("xlsx");

const svc = require("../services/medicineImportService");
const Stockist = require("../models/Stockist");
const Company = require("../models/Company");
const Medicine = require("../models/Medicine");
const MedicineImport = require("../models/MedicineImport");
const User = require("../models/User");
const { issueAccessToken } = require("../utils/tokenService");

const SID_A = "507f1f77bcf86cd799439011";
const SID_B = "507f1f77bcf86cd799439012";
const CID = "507f1f77bcf86cd7994390c1";
const ADMIN = "507f1f77bcf86cd799439001";

// ---------------------------------------------------------------- fakes -----
let seq = 0;
const oid = () => (0x600000000000000000000000n + BigInt(++seq)).toString(16).padStart(24, "0");

function makeFakes() {
  const meds = []; // medicine docs
  const jobs = new Map();
  const calls = { bulkWrites: [], companyUpdates: [], stockistUpdates: [] };
  let failBulk = null; // (ops) => error | undefined

  const Med = {
    find: (f) => ({
      select: () => ({
        lean: async () => meds.filter((m) => String(m.company) === String(f.company)).map((m) => ({ ...m })),
      }),
    }),
    bulkWrite: async (ops) => {
      calls.bulkWrites.push(ops.length);
      if (failBulk) {
        const e = failBulk(ops);
        if (e) throw e;
      }
      for (const op of ops) {
        if (op.insertOne) meds.push({ _id: oid(), ...JSON.parse(JSON.stringify(op.insertOne.document)) });
        else if (op.updateOne) {
          const { filter, update } = op.updateOne;
          const doc = meds.find((m) => m._id === filter._id);
          if (!doc) continue;
          const guard = Object.keys(filter).find((k) => k !== "_id");
          if (guard && !(doc[guard] === null || doc[guard] === undefined || doc[guard] === "")) continue;
          if (update.$set) Object.assign(doc, update.$set);
          if (update.$addToSet) {
            for (const [k, v] of Object.entries(update.$addToSet)) {
              doc[k] = doc[k] || [];
              if (!doc[k].includes(v)) doc[k].push(v);
            }
          }
        }
      }
      return {};
    },
  };
  const setDeep = (o, path, v) => {
    const parts = path.split(".");
    let cur = o;
    parts.slice(0, -1).forEach((p) => (cur = cur[p] = cur[p] || {}));
    cur[parts.at(-1)] = v;
  };
  const Jobs = {
    findById: (id) => ({ lean: async () => (jobs.get(String(id)) ? structuredClone(jobs.get(String(id))) : null) }),
    updateOne: async (f, u) => {
      const j = jobs.get(String(f._id));
      if (!j) return;
      for (const [k, v] of Object.entries(u.$set || {})) setDeep(j, k, v);
      for (const [k, v] of Object.entries(u.$push || {})) (j[k] = j[k] || []).push(...v.$each);
    },
  };
  const Co = { updateOne: async (...a) => calls.companyUpdates.push(a) };
  const St = { updateOne: async (...a) => calls.stockistUpdates.push(a) };
  return {
    deps: { Medicine: Med, Company: Co, Stockist: St, MedicineImport: Jobs },
    meds, jobs, calls,
    setFail: (fn) => (failBulk = fn),
    addJob: (over = {}) => {
      const id = oid();
      jobs.set(id, {
        _id: id, stockist: SID_A, stockistName: "Stockist A", company: CID, companyName: "Acme",
        status: "previewed", progress: { processedRows: 0 }, rowErrors: [], ...over,
      });
      return id;
    },
  };
}

const sheetBuffer = (aoa, bookType = "xlsx") => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "S");
  return XLSX.write(wb, { type: "buffer", bookType });
};
const HDR = ["Medicine Name*", "Generic Name", "Manufacturer", "Category", "Price"];
const rowsFor = (n) => Array.from({ length: n }, (_, i) => [`Med ${i}`, `Gen ${i % 50}`, "Acme Pharma", i % 2 ? "Tablet" : "Syrup", 10 + (i % 90)]);
const loadValid = (buf, ext = ".xlsx") => async () => {
  const p = svc.parseSheet(buf, ext);
  return svc.validateRows(p.rows, p.columnMap).valid;
};

// ------------------------------------------------------ parsing/validation --
test("parses xlsx, xls and csv", () => {
  const aoa = [HDR, ["Dolo 650", "Paracetamol", "Micro Labs", "Tablet", 30]];
  for (const [bt, ext] of [["xlsx", ".xlsx"], ["biff8", ".xls"], ["csv", ".csv"]]) {
    const p = svc.parseSheet(sheetBuffer(aoa, bt), ext);
    const { valid, errors } = svc.validateRows(p.rows, p.columnMap);
    assert.equal(valid.length, 1, ext);
    assert.equal(errors.length, 0, ext);
    assert.equal(valid[0].name, "Dolo 650");
    assert.equal(valid[0].price, 30);
  }
});

test("rejects invalid files: wrong content, empty, missing header, unsupported ext", () => {
  assert.throws(() => svc.parseSheet(Buffer.from("MZ\u0000\u0000binary"), ".csv"), /does not match/);
  assert.throws(() => svc.parseSheet(Buffer.from("not a zip at all"), ".xlsx"), /does not match/);
  assert.throws(() => svc.parseSheet(Buffer.from("PK\u0003\u0004garbage-not-a-workbook"), ".xlsx"), /Could not read|empty|Missing/);
  assert.throws(() => svc.parseSheet(sheetBuffer([["A", "B", "C", "D", "E"], ["a", "b", "c", "d", "e"]]), ".xlsx"), /Medicine Name/);
  assert.throws(() => svc.parseSheet(Buffer.from("x"), ".exe"), /Unsupported/);
});

test("row-level validation errors and duplicate detection inside the file", () => {
  const long = "x".repeat(121);
  const aoa = [
    HDR,
    ["Good One", "", "", "", "12.5"],
    ["", "g", "", "", ""],                 // missing name
    ["A", "", "", "", ""],                 // too short
    [long, "", "", "", ""],                // too long
    ["Bad Price", "", "", "", "abc"],
    ["Neg Price", "", "", "", -5],
    ["  good   ONE ", "", "", "", ""],     // duplicate (case/space-insensitive) of row 2
    ["Rupee", "", "", "", "₹1,200.50"],
    [],                                    // blank line ignored
  ];
  const p = svc.parseSheet(sheetBuffer(aoa), ".xlsx");
  const { valid, errors, stats } = svc.validateRows(p.rows, p.columnMap);
  assert.deepEqual(valid.map((v) => v.name), ["Good One", "Rupee"]);
  assert.equal(valid[1].price, 1200.5);
  const codes = errors.map((e) => `${e.row}:${e.code}`);
  assert.deepEqual(codes, [
    "3:MISSING_NAME", "4:NAME_TOO_SHORT", "5:NAME_TOO_LONG",
    "6:INVALID_PRICE", "7:INVALID_PRICE", "8:DUPLICATE_IN_FILE",
  ]);
  assert.equal(stats.duplicateInFile, 1);
  assert.equal(stats.invalidRows, 5);
  assert.equal(stats.totalRows, 8);
});

test("error report CSV neutralises spreadsheet formulas", () => {
  const csv = svc.errorsToCsv([{ row: 2, name: "=HYPERLINK(\"x\")", code: "X", message: "a,b" }]);
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /"a,b"/);
});

test("template downloads parse back with the importer", () => {
  for (const [fmt, ext] of [["xlsx", ".xlsx"], ["csv", ".csv"]]) {
    const p = svc.parseSheet(svc.buildTemplate(fmt), ext);
    assert.equal(svc.validateRows(p.rows, p.columnMap).valid.length, 2);
  }
});

// -------------------------------------------------------------- import job --
test("imports 20,000 medicines in batches of <=500 and reports exact stats", async () => {
  const f = makeFakes();
  const buf = sheetBuffer([HDR, ...rowsFor(20000)]);
  const t0 = process.hrtime.bigint();
  const jobId = f.addJob();
  const res = await svc.runImportJob(jobId, f.deps, loadValid(buf));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  20k import (parse+validate+classify+40 batches, in-memory fake DB): ${Math.round(ms)} ms`);
  assert.equal(res.status, "completed");
  assert.equal(f.meds.length, 20000);
  assert.equal(f.calls.bulkWrites.length, 40);
  assert.ok(Math.max(...f.calls.bulkWrites) <= 500);
  const j = f.jobs.get(jobId);
  assert.equal(j.progress.created, 20000);
  assert.equal(j.progress.processedRows, 20000);
  assert.equal(j.progress.failed, 0);
  assert.ok(f.meds.every((m) => m.stockists.length === 1 && m.stockists[0] === SID_A && m.company === CID));
});

test("retry after completion is idempotent: nothing duplicated, all counted as duplicates", async () => {
  const f = makeFakes();
  const buf = sheetBuffer([HDR, ...rowsFor(1200)]);
  const first = f.addJob();
  await svc.runImportJob(first, f.deps, loadValid(buf));
  const second = f.addJob();
  await svc.runImportJob(second, f.deps, loadValid(buf));
  assert.equal(f.meds.length, 1200);
  const j = f.jobs.get(second);
  assert.equal(j.progress.created, 0);
  assert.equal(j.progress.duplicatesSkipped, 1200);
});

test("resume from checkpoint after a crash creates no duplicates", async () => {
  const f = makeFakes();
  const buf = sheetBuffer([HDR, ...rowsFor(2000)]);
  const jobId = f.addJob();
  let n = 0;
  f.setFail(() => (++n === 3 ? new Error("connection lost") : undefined)); // 3rd batch dies
  await assert.rejects(svc.runImportJob(jobId, f.deps, loadValid(buf)), /connection lost/);
  assert.equal(f.jobs.get(jobId).status, "failed");
  assert.equal(f.jobs.get(jobId).progress.processedRows, 1000);
  assert.equal(f.meds.length, 1000);
  f.setFail(null);
  const res = await svc.runImportJob(jobId, f.deps, loadValid(buf));
  assert.equal(res.status, "completed");
  assert.equal(f.meds.length, 2000);
  assert.equal(new Set(f.meds.map((m) => m.name)).size, 2000);
  assert.equal(f.jobs.get(jobId).progress.created, 2000);
});

test("partial write failures are recorded per row and the rest still import", async () => {
  const f = makeFakes();
  const buf = sheetBuffer([HDR, ...rowsFor(10)]);
  const jobId = f.addJob();
  f.setFail((ops) => {
    const e = new Error("bulk");
    e.writeErrors = [{ index: 2, errmsg: "E11000 simulated" }, { index: 7, errmsg: "validation" }];
    // apply everything except the failed ones, like Mongo's unordered bulk
    ops.forEach((op, i) => { if (![2, 7].includes(i) && op.insertOne) f.meds.push({ _id: oid(), ...op.insertOne.document }); });
    return e;
  });
  const res = await svc.runImportJob(jobId, f.deps, loadValid(buf));
  assert.equal(res.status, "completed_with_errors");
  const j = f.jobs.get(jobId);
  assert.equal(j.progress.created, 8);
  assert.equal(j.progress.failed, 2);
  assert.deepEqual(j.rowErrors.map((e) => e.row), [4, 9]); // sheet rows (header = 1)
  assert.equal(j.rowErrors[0].code, "WRITE_ERROR");
});

test("existing medicine of another stockist is linked, never overwritten", async () => {
  const f = makeFakes();
  f.meds.push(
    { _id: "m1", name: "Dolo 650", company: CID, price: 30, genericName: "", stockists: [SID_B], stockistNames: ["Stockist B"] },
    { _id: "m2", name: "Crocin", company: CID, price: 20, stockists: [SID_A], stockistNames: ["Stockist A"] }, // already ours
    { _id: "m3", name: "Elsewhere", company: "other-company", price: 5, stockists: [SID_B] },
  );
  const buf = sheetBuffer([HDR, ["dolo  650", "Paracetamol", "", "", 999], ["CROCIN", "", "", "", 1], ["Elsewhere", "", "", "", 77]]);
  const jobId = f.addJob();
  await svc.runImportJob(jobId, f.deps, loadValid(buf));
  const dolo = f.meds.find((m) => m._id === "m1");
  assert.deepEqual(dolo.stockists, [SID_B, SID_A], "other stockist preserved, ours added");
  assert.equal(dolo.price, 30, "existing price NOT overwritten");
  assert.equal(dolo.genericName, "Paracetamol", "empty field filled");
  assert.equal(f.meds.find((m) => m._id === "m2").price, 20);
  assert.deepEqual(f.meds.find((m) => m._id === "m3").stockists, [SID_B], "other company untouched");
  const elsewhereNew = f.meds.find((m) => m.name === "Elsewhere" && m.company === CID);
  assert.ok(elsewhereNew, "same name under a different company is a new medicine");
  const j = f.jobs.get(jobId);
  assert.equal(j.progress.linked, 1);
  assert.equal(j.progress.created, 1);
  assert.equal(j.progress.duplicatesSkipped, 1);
});

// ------------------------------------------------------------- HTTP / auth --
let server, root;
const stockistStub = (docs) => (id) => {
  const doc = docs[String(id)] || null;
  return {
    select: () => {
      const p = Promise.resolve(doc ? { ...doc, toObject() { return { ...doc }; } } : null);
      p.lean = async () => doc;
      return p;
    },
  };
};
let lastMedFilter;

before(async () => {
  const sel = (doc) => ({ select: async () => (doc ? { toObject: () => doc } : null) });
  User.findById = (id) => (String(id) === ADMIN ? sel({ _id: ADMIN, role: "admin" }) : sel(null));
  const stockists = {
    [SID_A]: { _id: SID_A, name: "Stockist A", registrationFeeStatus: "paid", maintenanceRequired: false, companies: [] },
    [SID_B]: { _id: SID_B, name: "Stockist B", registrationFeeStatus: "paid", maintenanceRequired: false, companies: [] },
  };
  Stockist.findById = stockistStub(stockists);
  Company.findById = (id) => ({
    select: () => ({ lean: async () => (String(id) === CID ? { _id: CID, name: "Acme", stockists: [SID_B] } : null) }),
  });
  Medicine.countDocuments = async (f) => { lastMedFilter = f; return 0; };
  Medicine.find = (f) => { lastMedFilter = f; return { select: () => ({ sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [] }) }) }) }) }; };
  MedicineImport.create = async () => { throw new Error("must not be created"); };

  const app = express();
  app.use(express.json());
  app.use("/api/admin/medicine-import", require("../routes/medicineImport"));
  app.use("/api/medicine", require("../routes/medicine"));
  await new Promise((r) => { server = app.listen(0, r); });
  root = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server && server.close());

const tok = (userId, role) => issueAccessToken({ userId, email: "x@example.com", role });
const adminTok = () => tok(ADMIN, "admin");
const stockistTok = (id) => tok(id, "stockist");

test("import endpoints: 401 anonymous, 403 stockist, never reachable without admin", async () => {
  const paths = ["/stockists", `/stockists/${SID_A}/companies`, "/template", "/", "/abc", "/abc/errors.csv"];
  for (const p of paths) {
    const anon = await fetch(`${root}/admin/medicine-import${p}`);
    assert.equal(anon.status, 401, `anon ${p}`);
    const st = await fetch(`${root}/admin/medicine-import${p}`, { headers: { Authorization: `Bearer ${stockistTok(SID_A)}` } });
    assert.equal(st.status, 403, `stockist ${p}`);
  }
  for (const p of ["/abc/start", "/abc/retry", "/upload"]) {
    const st = await fetch(`${root}/admin/medicine-import${p}`, { method: "POST", headers: { Authorization: `Bearer ${stockistTok(SID_A)}` } });
    assert.equal(st.status, 403, `stockist POST ${p}`);
  }
});

test("admin can download the template", async () => {
  const r = await fetch(`${root}/admin/medicine-import/template?format=csv`, { headers: { Authorization: `Bearer ${adminTok()}` } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Medicine Name/);
});

test("upload rejects unsupported extension and missing file", async () => {
  const fd = new FormData();
  fd.append("file", new Blob(["hello"]), "evil.exe");
  const r = await fetch(`${root}/admin/medicine-import/upload`, { method: "POST", headers: { Authorization: `Bearer ${adminTok()}` }, body: fd });
  assert.equal(r.status, 400);
  const r2 = await fetch(`${root}/admin/medicine-import/upload`, { method: "POST", headers: { Authorization: `Bearer ${adminTok()}` }, body: new FormData() });
  assert.equal(r2.status, 400);
});

test("stockist data isolation on GET /api/medicine/scoped", async () => {
  // A stockist always gets their own inventory filter, whatever they ask for.
  let r = await fetch(`${root}/medicine/scoped?company=${CID}&q=dolo`, { headers: { Authorization: `Bearer ${stockistTok(SID_A)}` } });
  assert.equal(r.status, 200);
  assert.equal(String(lastMedFilter.stockists), SID_A);
  assert.equal(String(lastMedFilter.company), CID);
  assert.ok(lastMedFilter.$or, "server-side search applied");
  // Asking for someone else's inventory is refused.
  r = await fetch(`${root}/medicine/scoped?stockist=${SID_B}`, { headers: { Authorization: `Bearer ${stockistTok(SID_A)}` } });
  assert.equal(r.status, 403);
  // Same stockist id explicitly is fine.
  r = await fetch(`${root}/medicine/scoped?stockist=${SID_A}`, { headers: { Authorization: `Bearer ${stockistTok(SID_A)}` } });
  assert.equal(r.status, 200);
  // Anonymous is refused; admin may view any stockist.
  assert.equal((await fetch(`${root}/medicine/scoped`)).status, 401);
  r = await fetch(`${root}/medicine/scoped?stockist=${SID_B}`, { headers: { Authorization: `Bearer ${adminTok()}` } });
  assert.equal(r.status, 200);
  assert.equal(String(lastMedFilter.stockists), SID_B);
  // Malformed ids / regex input cannot inject operators.
  r = await fetch(`${root}/medicine/scoped?company=%7B%22%24ne%22%3Anull%7D`, { headers: { Authorization: `Bearer ${adminTok()}` } });
  assert.equal(r.status, 400);
});

test("pagination metadata and limit cap", async () => {
  Medicine.countDocuments = async () => 20000;
  const r = await fetch(`${root}/medicine/scoped?page=3&limit=9999`, { headers: { Authorization: `Bearer ${adminTok()}` } });
  const j = await r.json();
  assert.equal(j.limit, 100);
  assert.equal(j.totalPages, 200);
  assert.equal(j.hasMore, true);
  Medicine.countDocuments = async (f) => { lastMedFilter = f; return 0; };
});

// ------------------------------------------- full HTTP flow (stubbed Mongo) --
test("end-to-end API flow: upload -> preview -> start -> progress -> error report", async () => {
  const f = makeFakes();
  const saved = {
    jobCreate: MedicineImport.create, jobFindById: MedicineImport.findById, jobFOU: MedicineImport.findOneAndUpdate,
    jobExists: MedicineImport.exists, jobFindOne: MedicineImport.findOne, jobUpdateOne: MedicineImport.updateOne, medFind: Medicine.find,
    medBulk: Medicine.bulkWrite, coFind: Company.findById, coUpd: Company.updateOne, stUpd: Stockist.updateOne,
  };
  const clone = (j) => (j ? structuredClone(j) : null);
  try {
    const mine = { _id: CID, name: "Acme", stockists: [SID_B] }; // company belongs to ANOTHER stockist only
    const linkCalls = [];
    Company.findById = () => ({ select: () => ({ lean: async () => mine }) });
    Company.updateOne = async (...a) => { linkCalls.push(a); return {}; };
    Stockist.updateOne = async () => ({});
    Medicine.find = f.deps.Medicine.find;
    Medicine.bulkWrite = f.deps.Medicine.bulkWrite;
    MedicineImport.create = async (doc) => { const id = oid(); f.jobs.set(id, { _id: id, createdAt: new Date(), ...doc }); return { _id: id }; };
    MedicineImport.findById = (id) => { const lean = async () => clone(f.jobs.get(String(id))); return { lean, select: () => ({ lean }) }; };
    MedicineImport.exists = async () => null;
    // "running with a fresh heartbeat" lookup used by the idempotent start path
    MedicineImport.findOne = (flt) => ({
      select: () => ({ lean: async () => { const j = f.jobs.get(String(flt._id)); return j && j.status === "running" ? { _id: j._id } : null; } }),
    });
    MedicineImport.updateOne = async (flt, u) => {
      const j = f.jobs.get(String(flt._id));
      if (!j) return;
      if (u.$unset) for (const k of Object.keys(u.$unset)) delete j[k];
      return f.deps.MedicineImport.updateOne(flt, u);
    };
    MedicineImport.findOneAndUpdate = (flt) => ({
      lean: async () => {
        const j = f.jobs.get(String(flt._id));
        if (!j || !flt.$or[0].status.$in.includes(j.status)) return null;
        Object.assign(j, { status: "running", lastHeartbeat: new Date(), attempts: (j.attempts || 0) + 1 });
        return clone(j);
      },
    });

    const aoa = [HDR, ...rowsFor(1300), ["", "no name", "", "", ""], ["Med 5", "dup of an earlier row", "", "", ""], ["Bad", "", "", "", "xyz"]];
    const fd = new FormData();
    fd.append("stockistId", SID_A);
    fd.append("companyId", CID);
    fd.append("file", new Blob([sheetBuffer(aoa)]), "meds.xlsx");
    const H = { Authorization: `Bearer ${adminTok()}` };
    let r = await fetch(`${root}/admin/medicine-import/upload`, { method: "POST", headers: H, body: fd });
    const up = await r.json();
    assert.equal(r.status, 201, JSON.stringify(up));
    assert.equal(up.data.summary.totalRows, 1303);
    assert.equal(up.data.summary.validRecords, 1300);
    assert.equal(up.data.summary.invalidRecords, 2);
    assert.equal(up.data.summary.duplicatesInFile, 1);
    assert.equal(up.data.records.length, 20);
    assert.equal(f.meds.length, 0, "preview must not write medicines");
    // company shared with another stockist is linked to this one, not rejected
    assert.ok(linkCalls.some(([, u]) => u.$addToSet && String(u.$addToSet.stockists) === SID_A), "stockist A linked to the company");
    const id = up.data.importId;

    r = await fetch(`${root}/admin/medicine-import/${id}/start`, { method: "POST", headers: H });
    assert.equal(r.status, 202);
    // double start while running is idempotent (no second run)
    const again = await fetch(`${root}/admin/medicine-import/${id}/start`, { method: "POST", headers: H });
    assert.ok([200, 202, 409].includes(again.status), `second start returned ${again.status}: ${await again.text()}`);

    let prog;
    for (let i = 0; i < 100; i++) {
      prog = (await (await fetch(`${root}/admin/medicine-import/${id}`, { headers: H })).json()).data;
      if (prog.status !== "running") break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.equal(prog.status, "completed");
    assert.equal(prog.progress.percent, 100);
    assert.equal(prog.result.imported, 1300);
    assert.equal(prog.result.duplicatesSkipped, 1);
    assert.equal(prog.result.failed, 2);
    assert.equal(f.meds.length, 1300);

    // starting a finished job is a no-op
    r = await fetch(`${root}/admin/medicine-import/${id}/start`, { method: "POST", headers: H });
    assert.equal((await r.json()).data.status, "completed");
    assert.equal(f.meds.length, 1300);

    r = await fetch(`${root}/admin/medicine-import/${id}/errors.csv`, { headers: H });
    const csv = await r.text();
    assert.match(csv, /MISSING_NAME/);
    assert.match(csv, /INVALID_PRICE/);
    assert.match(csv, /DUPLICATE_IN_FILE/);
  } finally {
    MedicineImport.create = saved.jobCreate; MedicineImport.findById = saved.jobFindById;
    MedicineImport.findOneAndUpdate = saved.jobFOU; MedicineImport.exists = saved.jobExists; MedicineImport.findOne = saved.jobFindOne;
    MedicineImport.updateOne = saved.jobUpdateOne; Medicine.find = saved.medFind; Medicine.bulkWrite = saved.medBulk;
    Company.findById = saved.coFind; Company.updateOne = saved.coUpd; Stockist.updateOne = saved.stUpd;
  }
});

test("headerless two-column list (NAME | PACK) imports; pack is part of the name", () => {
  const aoa = [
    ["CLAVPOD 50", "SYP"], ["HEMFER", "DROPS(15ML)"], [],
    ["TAXIM", "125MG Inj"], ["TAXIM", "250GM INJ"], ["TAXIM", "500MG INJ"],
    ["MEROSURE O", "DRY SYP 30ML"], ["MEROSURE O", "DRY SYP 60ML"], ["ONDEM INJ", " 2ML"],
  ];
  for (const [bt, ext] of [["xlsx", ".xlsx"], ["csv", ".csv"]]) {
    const p = svc.parseSheet(sheetBuffer(aoa, bt), ext);
    assert.equal(p.headerless, true);
    const { valid, errors } = svc.validateRows(p.rows, p.columnMap);
    assert.equal(errors.length, 0, ext);
    assert.equal(valid.length, 8, "same brand, different packs are NOT duplicates");
    assert.equal(valid[0].name, "CLAVPOD 50 SYP");
    assert.ok(valid.some((v) => v.name === "TAXIM 250GM INJ"));
  }
});
