// Load the environment file first: config.env, else .env. NO_ENV_FILE=1 uses only
// the variables already set (see config/loadEnv.js).
const { loadEnv } = require("./config/loadEnv");

const envFile = loadEnv();
if (envFile.existing.length > 1) {
  console.warn(
    "Multiple env files exist: only the FIRST one is loaded, the rest are ignored:",
    envFile.existing,
  );
}
if (envFile.path) console.log(`Loaded environment from ${envFile.path}`);
else if (!envFile.skipped) {
  console.warn("No env file found; environment variables may be missing. Checked:", envFile.candidates);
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
const logger = require("./utils/logger");
const { flushEvents } = require("./utils/eventLog");
const { applyIndexPolicy, reportMissingIndexes } = require("./utils/databaseIndexes");
const { watchDatabase, createShutdown } = require("./utils/lifecycle");
const { checkEnvironment } = require("./config/environment");

// Say what is wrong with the configuration before anything else starts.
const environment = checkEnvironment();
for (const problem of environment.deployProblems) console.warn("Configuration:", problem);
if (environment.errors.length) {
  for (const problem of environment.errors) console.error("Configuration:", problem);
  process.exit(1);
}

// Before any model is used.
const autoIndex = applyIndexPolicy();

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

    watchDatabase();
    // Requests fail within seconds, not after 30, while the database is away.
    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10000 });

    console.log("✅ MongoDB connected");
  } catch (error) {
    console.error("❌ MongoDB connection error:", describeError(error));
    process.exit(1);
  }
};

// Start server
const PORT = process.env.PORT || 5000;
const HOST = process.env.HOST || "0.0.0.0";

let server = null;
const shutdown = createShutdown({
  getServer: () => server,
  flush: flushEvents,
  closeDatabase: () => mongoose.disconnect(),
});

const startServer = async () => {
  try {
    await connectDB();
    if (!autoIndex) await reportMissingIndexes();

    server = app.listen(PORT, HOST, (error) => {
      // Express 5 reports a failed listen (port in use) here.
      if (error) {
        logger.alert("server.listen_failed", { error });
        process.exit(1);
      }
      logger.info("server.started", { host: HOST, port: Number(PORT), environment: process.env.NODE_ENV });
    });

    // Checked up front so that a bad mail password shows in the startup logs,
    // not on the first forgotten password. Never fatal, and not waited for: a
    // slow mail server must not keep the API down.
    const { verifyMailerOnStartup } = require("./utils/mailer");
    verifyMailerOnStartup().catch((error) => logger.warn("mailer.check_failed", { error }));
  } catch (error) {
    console.error("❌ Failed to start server:", describeError(error));
    process.exit(1);
  }
};

// PM2 stops and restarts a process with SIGINT; systemd and Docker use SIGTERM.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown(signal));

// After either of these the process state is unknown: finish running requests
// and exit with an error, so that the process manager starts a clean one.
process.on("unhandledRejection", (error) => {
  logger.alert("process.unhandled_rejection", { error });
  shutdown("unhandled_rejection", 1);
});
process.on("uncaughtException", (error) => {
  logger.alert("process.uncaught_exception", { error });
  shutdown("uncaught_exception", 1);
});

startServer();
