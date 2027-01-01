const mongoose = require("mongoose");
const EventLog = require("../models/EventLog");
const logger = require("./logger");

const ATTEMPTS = 3;
const RETRY_MS = 250;
const pending = new Set();

async function write(entry) {
  for (let attempt = 1; ; attempt++) {
    try {
      await EventLog.create(entry);
      return true;
    } catch (err) {
      // An earlier attempt was stored although its answer was lost.
      if (err && err.code === 11000) return true;
      const permanent = err && (err.name === "ValidationError" || err.name === "CastError");
      if (permanent || attempt >= ATTEMPTS) {
        // The event itself goes to the log, so the record is not lost.
        logger.alert("audit.write_failed", { error: err, attempts: attempt, entry: { ...entry, _id: String(entry._id), userId: String(entry.userId) } });
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS * attempt));
    }
  }
}

// Audit logs must not break or delay the main request: callers do not wait and
// this never throws. Resolves to whether the event was stored.
const logEvent = (userId, userModel, eventType, metadata = {}) => {
  const entry = { _id: new mongoose.Types.ObjectId(), userId, userModel, eventType, metadata };
  const job = write(entry).finally(() => pending.delete(job));
  pending.add(job);
  return job;
};

// Waits for events still being written, before the database is closed.
const flushEvents = () => Promise.allSettled([...pending]);

module.exports = { logEvent, flushEvents };
