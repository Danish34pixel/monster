// Collects the JSON log lines written while `run` executes.
async function captureLogs(run) {
  const methods = ["log", "warn", "error"];
  const originals = methods.map((m) => console[m]);
  const lines = [];
  methods.forEach((m) => { console[m] = (...args) => lines.push(args.map(String).join(" ")); });
  let result;
  try {
    result = await run();
  } finally {
    methods.forEach((m, i) => { console[m] = originals[i]; });
  }
  const events = lines.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  return { result, text: lines.join("\n"), events, named: (name) => events.filter((e) => e && e.event === name) };
}

module.exports = { captureLogs };
