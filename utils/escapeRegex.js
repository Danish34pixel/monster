// Makes user text safe to place inside a RegExp or a MongoDB $regex.
module.exports = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
