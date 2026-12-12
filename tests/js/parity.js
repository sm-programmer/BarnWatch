// Run the viewer's query.js with vendored proj4js on fixed points. Prints JSON.
// Usage: node parity.js <viewer_dir> <data_dir> '<points json>' <radius_km>
const path = require("path");
const fs = require("fs");
const [viewer, dataDir, ptsJson, radius] = process.argv.slice(2);
const proj4 = require(path.join(viewer, "vendor", "proj4.js"));
const Q = require(path.join(viewer, "query.js"));
const P = Q.setupProj(proj4);
const cands = {};
for (const s of ["google", "microsoft"]) {
  const fc = JSON.parse(fs.readFileSync(path.join(dataDir, "restricted", `candidates_${s}.geojson`)));
  cands[s] = fc.features.map((f) => f.properties);
}
const vis = { sources: { google: true, microsoft: true }, tiers: { A: true, B: true, other: true } };
const out = JSON.parse(ptsJson).map(([lon, lat]) => {
  const [x, y] = P.toXY(lon, lat);
  const r = Q.query(cands, x, y, Number(radius), vis);
  const res = {};
  for (const s in r) res[s] = { count: r[s].count, groups: r[s].groups, area_m2: r[s].area_m2, nearest_m: r[s].nearest_m };
  return { x, y, res };
});
console.log(JSON.stringify(out));
