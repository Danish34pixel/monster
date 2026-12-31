// Makes user text safe to interpolate into HTML email bodies.
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

module.exports = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]);
