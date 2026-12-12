/* Radius query (spec section 8). Shared by the page and the node parity test.
 * Distance is Euclidean metres in EPSG:5880 between the query point and each
 * candidate's (x_m, y_m). Inside if distance <= radius_km * 1000.
 * Per source, over visible sources and tiers only: candidates inside, distinct
 * cluster_ids, sum of area_m2, and the distance to the nearest visible candidate.
 */
(function (root) {
  "use strict";
  const EPSG5880 = "+proj=poly +lat_0=0 +lon_0=-54 +x_0=5000000 +y_0=10000000 +ellps=GRS80 " +
    "+towgs84=0,0,0,0,0,0,0 +units=m +no_defs";

  function setupProj(proj4) {
    proj4.defs("EPSG:5880", EPSG5880);
    return {
      toXY: (lon, lat) => proj4("EPSG:4326", "EPSG:5880", [lon, lat]),
      toLonLat: (x, y) => proj4("EPSG:5880", "EPSG:4326", [x, y]),
    };
  }

  function query(cands, x, y, radiusKm, visible) {
    const r = radiusKm * 1000;
    const out = {};
    for (const src of Object.keys(cands)) {
      if (!visible.sources[src]) { out[src] = { hidden: true }; continue; }
      const rows = [];
      const groups = new Set();
      let area = 0;
      let nearest = Infinity;
      for (const p of cands[src]) {
        if (!visible.tiers[p.tier]) continue;
        const d = Math.hypot(p.x_m - x, p.y_m - y);
        if (d < nearest) nearest = d;
        if (d <= r) {
          rows.push({ p: p, d: d });
          groups.add(p.cluster_id);
          area += p.area_m2;
        }
      }
      out[src] = {
        count: rows.length, groups: groups.size, area_m2: area,
        nearest_m: nearest === Infinity ? null : nearest, rows: rows,
      };
    }
    return out;
  }

  const api = { EPSG5880: EPSG5880, setupProj: setupProj, query: query };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.FFQuery = api;
})(typeof window !== "undefined" ? window : globalThis);
