// Preloaded by `npm test` into every test process: the real .env is never read,
// and only a MongoDB on this machine can be opened.
const dotenv = require("dotenv");
dotenv.config = () => ({ parsed: {} });
delete process.env.MONGODB_URI;
delete process.env.MONGO_URI;

const mongoose = require("mongoose");
const openUri = mongoose.Connection.prototype.openUri;
mongoose.Connection.prototype.openUri = function (uri, options) {
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(String(uri))) {
    return Promise.reject(new Error("Tests may only connect to a local MongoDB."));
  }
  return openUri.call(this, uri, options);
};
