// Process lifecycle: database connection monitoring, readiness and shutdown.
const mongoose = require("mongoose");
const logger = require("./logger");

let stopping = false;

function watchDatabase(connection = mongoose.connection) {
  connection.on("disconnected", () => {
    if (!stopping) logger.alert("database.disconnected");
  });
  connection.on("reconnected", () => logger.info("database.reconnected"));
  connection.on("error", (error) => logger.alert("database.error", { error }));
}

// True only if the database answers now. Reads nothing from any collection.
async function isReady(connection = mongoose.connection, timeoutMs = 2000) {
  if (stopping || connection.readyState !== 1) return false;
  let timer;
  try {
    await Promise.race([
      connection.db.admin().command({ ping: 1 }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ping timed out")), timeoutMs); }),
    ]);
    return true;
  } catch (error) {
    logger.warn("database.ping_failed", { error });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops taking requests, lets running ones finish, writes outstanding audit
 * events, closes the database, then exits. Connections that never end (event
 * streams) are cut after `drainMs`; the process always ends within `forceMs`.
 */
function createShutdown({ getServer, flush, closeDatabase, exit = process.exit, drainMs = 5000, forceMs = 10000 }) {
  let running = null;
  return (reason, code = 0) => {
    if (running) return running;
    stopping = true;
    logger.info("server.stopping", { reason });
    const force = setTimeout(() => {
      logger.alert("server.stop_forced", { reason });
      exit(1);
    }, forceMs);
    running = (async () => {
      try {
        const server = getServer();
        if (server) {
          const closed = new Promise((resolve) => server.close(resolve));
          server.closeIdleConnections();
          const cut = setTimeout(() => server.closeAllConnections(), drainMs);
          await closed;
          clearTimeout(cut);
        }
        await flush();
        await closeDatabase();
        logger.info("server.stopped", { reason });
      } catch (error) {
        logger.alert("server.stop_failed", { reason, error });
        code = 1;
      }
      clearTimeout(force);
      exit(code);
    })();
    return running;
  };
}

module.exports = { watchDatabase, isReady, createShutdown, __test: { reset: () => { stopping = false; } } };
