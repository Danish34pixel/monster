// Finds and loads the environment file. Shared by server.js and the preflight
// check, so preflight judges exactly the settings the server would start with.
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");

const APP_DIR = path.join(__dirname, "..");

/**
 * Loads the FIRST file that exists: config.env, then .env, beside server.js and
 * then in the current directory. Its values replace any already set (override):
 * process managers such as PM2 keep injecting the values they were first started
 * with, which would otherwise silently win over an edited file.
 * NO_ENV_FILE=1: read no file, use only the variables already set. Needed by
 * anything that runs against a test database.
 * Returns { path, skipped, existing, candidates }; path is null if none was read.
 */
function loadEnv({ dirs = [APP_DIR, process.cwd()] } = {}) {
  const candidates = [...new Set(dirs.flatMap((dir) => ["config.env", ".env"].map((name) => path.join(dir, name))))];
  if (process.env.NO_ENV_FILE === "1") return { path: null, skipped: true, existing: [], candidates };
  const existing = candidates.filter((file) => fs.existsSync(file));
  if (!existing.length) return { path: null, skipped: false, existing, candidates };
  const { error } = dotenv.config({ path: existing[0], override: true, quiet: true });
  if (error) throw new Error(`Could not read ${existing[0]} (${error.code || "unknown error"})`);
  return { path: existing[0], skipped: false, existing, candidates };
}

module.exports = { loadEnv };
