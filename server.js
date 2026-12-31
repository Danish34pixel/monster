// directory first (Backend/), then fall back to the process cwd. This
// avoids issues when nodemon or scripts run from the repository root.
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");

const envCandidates = [
  path.join(__dirname, "config.env"),
  path.join(__dirname, ".env"),
  path.join(process.cwd(), "config.env"),
  path.join(process.cwd(), ".env"),
];

// Make the whole resolution order visible up front — the loop below stops
// at the FIRST candidate that exists, so if a stale config.env sits next to
// the real .env (config.env is checked first), .env is never even opened
// and every edit to it is silently a no-op. This log makes that
// misconfiguration impossible to miss.
console.log(
  "env candidates (checked in order, first match wins):",
  envCandidates.map((p) => `${p} [${fs.existsSync(p) ? "EXISTS" : "missing"}]`),
);
const existingCandidates = envCandidates.filter((p) => fs.existsSync(p));
if (existingCandidates.length > 1) {
  console.warn(
    "⚠️  Multiple env files exist — only the FIRST one is loaded, the rest are silently ignored:",
    existingCandidates,
  );
}

let loaded = false;
for (const p of envCandidates) {
  if (fs.existsSync(p)) {
    // override: true is deliberate — by default dotenv will NOT overwrite a
    // process.env var that's already set. Process managers (PM2 chief among
    // them) can snapshot/cache env vars from whatever shell first launched
    // the process and keep injecting that stale value into every restart
    // unless explicitly told to refresh (`pm2 restart --update-env`) — with
    // the default (non-override) dotenv behavior, that stale value would
    // silently win over .env forever, no matter how many times .env is
    // edited on disk. This is a known real cause of a "fixed" .env value
    // never actually taking effect. Forcing override here makes the .env
    // file on disk always the source of truth, every single restart.
    dotenv.config({ path: p, override: true });
    console.log(`Loaded environment from ${p}`);
    loaded = true;
    break;
  }
}

if (!loaded) {
  // No env file found in Backend or current working dir. Still call dotenv
  // (no-op) to keep behavior consistent, but warn the user.
  dotenv.config();
  console.warn(
    "No config.env or .env file found in Backend or current working directory. Environment variables may be missing.",
  );
}

// Confirms dotenv actually populated process.env (vs. silently no-op'ing —
// e.g. wrong working directory, file present but empty) before anything
// downstream relies on SMTP_* credentials.
console.log(
  "dotenv check -> SMTP_USER present:",
  Boolean(process.env.SMTP_USER || process.env.EMAIL_USER),
  "| SMTP_PASS set:",
  Boolean(process.env.SMTP_PASS || process.env.EMAIL_PASS),
);

// Confirms the deployed process actually has FRONTEND_URL in memory right
// after boot — check this in `pm2 logs` after any .env edit + restart. A
// missing value here (not just a wrong one) means PM2 is still running the
// old process, or dotenv loaded the wrong file — see the
// "Loaded environment from <path>" line logged just above for which file it read.
console.log("Loaded FRONTEND_URL:", process.env.FRONTEND_URL);

const mongoose = require("mongoose");
const { describeError } = require("./utils/safeLog");
const { checkEnvironment } = require("./config/environment");

// Say what is wrong with the configuration before anything else starts.
const environment = checkEnvironment();
for (const problem of environment.deployProblems) console.warn("Configuration:", problem);
if (environment.errors.length) {
  for (const problem of environment.errors) console.error("Configuration:", problem);
  process.exit(1);
}

// Loaded after the environment: routes read it at load time.
const app = require("./app");

// MongoDB connection
const connectDB = async () => {
  try {
    // Support multiple common environment variable names for the MongoDB URI.
    // This project historically referenced `MONGO_URI` in code but some
    // env files use `MONGODB_URI` or `DB_URI`. Accept any of them.
    const mongoUri =
      process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;

    if (!mongoUri || typeof mongoUri !== "string") {
      throw new Error(
        "MongoDB connection string not set. Please add MONGO_URI (or MONGODB_URI/DB_URI) to config.env or .env and restart.",
      );
    }

    console.log(
      `Using MongoDB URI from ${
        process.env.MONGO_URI
          ? "MONGO_URI"
          : process.env.MONGODB_URI
            ? "MONGODB_URI"
            : "DB_URI"
      }`,
    );

    const conn = await mongoose.connect(mongoUri, {
      useNewUrlParser: true,
      useUnifiedTopology: true,
    });

    console.log(`✅ MongoDB Connected: ${conn.connection.host}`);
  } catch (error) {
    console.error("❌ MongoDB connection error:", describeError(error));
    process.exit(1);
  }
};

// Start server
const PORT = process.env.PORT || 5000;
const HOST = process.env.HOST || "0.0.0.0";

const startServer = async () => {
  try {
    await connectDB();

    // Verify the Gmail SMTP connection up front so a misconfigured/expired
    // App Password is caught in startup logs, not on the first user's
    // forgot-password request. Never fatal — email is not required for the
    // rest of the app to run.
    const { verifyMailerOnStartup } = require("./utils/mailer");
    await verifyMailerOnStartup();

    app.listen(PORT, HOST, () => {
      console.log(`Server running on ${HOST}:${PORT}`);
      console.log(`Environment: ${process.env.NODE_ENV}`);
      console.log(`Health check: http://localhost:${PORT}/health`);
    });
  } catch (error) {
    console.error("❌ Failed to start server:", error);
    process.exit(1);
  }
};
// Handle unhandled promise rejections
process.on("unhandledRejection", (err) => {
  console.error("Unhandled Promise Rejection:", describeError(err));
  process.exit(1);
});

// Handle uncaught exceptions
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", describeError(err));
  process.exit(1);
});

startServer();
