// BE-01: tracked files must not carry credentials. Reports file and line only,
// never the matched text.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

const PATTERNS = {
  "database URI with password": /(mongodb(\+srv)?|redis|rediss):\/\/[^:\s"'<\/]*:[^@\s"'<]+@(?![\w.-]*example)/,
  "Razorpay key id": /rzp_(live|test)_[A-Za-z0-9]{10,}/,
  "JSON web token": /eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{20,}/,
  "private key": /BEGIN [A-Z ]*PRIVATE KEY/,
};
// Invented values used to test redaction.
const FIXTURES = new Set(["tests/sensitiveLogging.test.js"]);

test("tracked and new files contain no credential patterns", () => {
  const files = git("ls-files", "--cached", "--others", "--exclude-standard")
    .split("\n")
    .filter((f) => f && !FIXTURES.has(f) && !/package-lock|\.png$/.test(f))
    .filter((f) => fs.existsSync(path.join(root, f)));
  const hits = [];
  for (const file of files) {
    fs.readFileSync(path.join(root, file), "utf8").split("\n").forEach((line, i) => {
      for (const [label, pattern] of Object.entries(PATTERNS)) {
        if (pattern.test(line)) hits.push(`${file}:${i + 1} ${label}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});

test("secret, key and backup files are ignored and untracked", () => {
  for (const name of [".env", ".env.example", ".env.production", "config.env", "server.pem", "release.jks", "dump.bak", "errlog.txt", "db_debug.txt"]) {
    assert.doesNotThrow(() => git("check-ignore", "-q", name), `${name} is not ignored`);
  }
  assert.equal(git("ls-files", "-ci", "--exclude-standard").trim(), "");
});
