// node tests/js/run_core.cjs <input.json>: runs the browser import core on recorded inputs and prints the pack.
// Input: {req, rules, google: {lonlat, polys}, microsoft: [{id, geometry}], wc: {builtup_north_of: lat}}
const fs = require("fs");
const core = require("../../viewer/import-core.js");
const inp = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const toPoly = (p) => ({ id: p.id, mp: core.toMP(p.geometry) });
// the sources check they get what the browser downloaders need: the county outline and its bounding box
const need = (region) => {
  if (!region.geometry || !region.geometry.type || region.bbox.length !== 4) throw new Error("data source got an incomplete region");
};
const src = {
  google: async (region) => { need(region); return { lonlat: inp.google.lonlat, polys: inp.google.polys.map(toPoly) }; },
  microsoft: async (region) => { need(region); return inp.microsoft.map(toPoly); },
  wcSample: async (lon, lat) => lat.map((y) => (y > inp.wc.builtup_north_of ? 50 : 40)),
};
core.runImport(inp.req, src, inp.rules, () => {})
  .then((pack) => process.stdout.write(JSON.stringify(pack)))
  .catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
