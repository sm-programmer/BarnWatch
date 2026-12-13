/* County import, network-free part: the frozen barn rules, scoring and pack building.
 * A line-for-line port of src/farmfinder/region_import.py, candidates.py and
 * scripts/build_app_data.py (score, roof_bands, housing). tests/test_import_parity.py
 * runs both on the same footprints and compares the results.
 * Needs proj4 and polygonClipping (globals in the browser, require() in Node).
 * Geometry: a polygon is an array of closed rings; "mp" is an array of polygons. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./vendor/proj4.js"), require("./vendor/polygon-clipping.js"));
  else root.BWCore = factory(root.proj4, root.polygonClipping);
})(typeof self !== "undefined" ? self : this, function (proj4, pc) {
  "use strict";

  class ImportStop extends Error {}

  /* ---------- small helpers ---------- */
  const rnd = (x, d) => Number(x.toFixed(d));
  function sha1hex(str) {
    const b = new TextEncoder().encode(str), n = b.length, words = ((n + 8) >> 6) + 1, w = new Uint32Array(words * 16);
    for (let i = 0; i < n; i++) w[i >> 2] |= b[i] << (24 - (i % 4) * 8);
    w[n >> 2] |= 0x80 << (24 - (n % 4) * 8);
    w[words * 16 - 1] = n * 8;
    let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
    const x = new Uint32Array(80);
    for (let blk = 0; blk < w.length; blk += 16) {
      for (let t = 0; t < 16; t++) x[t] = w[blk + t];
      for (let t = 16; t < 80; t++) { const v = x[t - 3] ^ x[t - 8] ^ x[t - 14] ^ x[t - 16]; x[t] = (v << 1) | (v >>> 31); }
      let a = h0, bb = h1, c = h2, d = h3, e = h4;
      for (let t = 0; t < 80; t++) {
        const f = t < 20 ? (bb & c) | (~bb & d) : t < 40 ? bb ^ c ^ d : t < 60 ? (bb & c) | (bb & d) | (c & d) : bb ^ c ^ d;
        const k = t < 20 ? 0x5a827999 : t < 40 ? 0x6ed9eba1 : t < 60 ? 0x8f1bbcdc : 0xca62c1d6;
        const tmp = (((a << 5) | (a >>> 27)) + f + e + k + x[t]) >>> 0;
        e = d; d = c; c = (bb << 30) | (bb >>> 2); bb = a; a = tmp;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + bb) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
    }
    return [h0, h1, h2, h3, h4].map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
  }

  function utmCrs(lon, lat) {
    const zone = Math.min(60, Math.floor((lon + 180) / 6) + 1);
    return { code: `EPSG:${(lat >= 0 ? 32600 : 32700) + zone}`, def: `+proj=utm +zone=${zone}${lat < 0 ? " +south" : ""} +datum=WGS84 +units=m +no_defs` };
  }
  const regionKey = (iso3, id) => `${iso3}-${id}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);

  /* ---------- geometry ---------- */
  const toMP = (g) => (g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : null);
  const fromMP = (mp) => (mp.length === 1 ? { type: "Polygon", coordinates: mp[0] } : { type: "MultiPolygon", coordinates: mp });
  const mapMP = (mp, f) => mp.map((poly) => poly.map((ring) => ring.map((p) => f(p[0], p[1]))));
  // Signed ring area, measured from the ring's first point so large UTM coordinates do not cancel out.
  function ringSigned(r) {
    const x0 = r[0][0], y0 = r[0][1];
    let a = 0;
    for (let i = 0; i < r.length - 1; i++) a += (r[i][0] - x0) * (r[i + 1][1] - y0) - (r[i + 1][0] - x0) * (r[i][1] - y0);
    return a / 2;
  }
  const polyArea = (poly) => poly.reduce((t, r, i) => t + (i ? -1 : 1) * Math.abs(ringSigned(r)), 0);
  const mpArea = (mp) => mp.reduce((t, p) => t + polyArea(p), 0);
  function centroid(mp) {
    const bx = mp[0][0][0][0], by = mp[0][0][0][1];  // base point, as GEOS does, to keep precision
    let A = 0, cx = 0, cy = 0;
    for (const poly of mp) poly.forEach((r, k) => {
      const s = ringSigned(r), sign = (k ? -1 : 1) * Math.sign(s) || 0;
      let x = 0, y = 0;
      for (let i = 0; i < r.length - 1; i++) {
        const ax = r[i][0] - bx, ay = r[i][1] - by, cx2 = r[i + 1][0] - bx, cy2 = r[i + 1][1] - by, f = ax * cy2 - cx2 * ay;
        x += (ax + cx2) * f; y += (ay + cy2) * f;
      }
      A += sign * s; cx += (sign * x) / 6; cy += (sign * y) / 6;
    });
    return A ? [bx + cx / A, by + cy / A] : mp[0][0][0].slice();
  }
  function bbox(mp) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const poly of mp) for (const p of poly[0]) { if (p[0] < b[0]) b[0] = p[0]; if (p[1] < b[1]) b[1] = p[1]; if (p[0] > b[2]) b[2] = p[0]; if (p[1] > b[3]) b[3] = p[1]; }
    return b;
  }
  function hull(pts) {
    const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }
  // Minimum-area rotated rectangle (shapely minimum_rotated_rectangle): 4 corners, or null if degenerate.
  function mrr(mp) {
    const h = hull([].concat(...mp.map((poly) => poly[0])));
    if (h.length < 3) return null;
    let best = null;
    for (let i = 0; i < h.length; i++) {
      const a = h[i], b = h[(i + 1) % h.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (!L) continue;
      const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (const q of h) { const u = q[0] * ux + q[1] * uy, v = -q[0] * uy + q[1] * ux; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
      const area = (u1 - u0) * (v1 - v0);
      if (!best || area < best.area) best = { area, ux, uy, u0, u1, v0, v1 };
    }
    if (!best || best.area <= 0) return null;
    const { ux, uy, u0, u1, v0, v1 } = best, P = (u, v) => [u * ux - v * uy, u * uy + v * ux];
    return [P(u0, v0), P(u1, v0), P(u1, v1), P(u0, v1)];
  }
  const axialDiff = (a, b) => { const d = Math.abs(a - b) % 180; return Math.min(d, 180 - d); };
  // area, width, length, aspect, orientation (long-axis angle, 0-180, from grid east): geometry.measure
  function measure(mp) {
    const area = mpArea(mp), c = mrr(mp);
    if (!c) return { area, width: 0, length: 0, aspect: Infinity, orient: NaN };
    const e1 = [c[1][0] - c[0][0], c[1][1] - c[0][1]], e2 = [c[2][0] - c[1][0], c[2][1] - c[1][1]];
    const l1 = Math.hypot(...e1), l2 = Math.hypot(...e2), le = l1 >= l2 ? e1 : e2;
    const length = Math.max(l1, l2), width = Math.min(l1, l2);
    return { area, width, length, aspect: width > 0 ? length / width : Infinity, orient: (((Math.atan2(le[1], le[0]) * 180) / Math.PI) % 180 + 180) % 180, rect: c };
  }
  // Interior point by the GEOS scan-line method (shapely point_on_surface).
  function pointOnSurface(mp) {
    let best = null, bw = -1;
    for (const poly of mp) {
      const r0 = poly[0];
      let y0 = Infinity, y1 = -Infinity;
      for (const p of r0) { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
      const cy = (y0 + y1) / 2;
      let hi = y1, lo = y0;
      for (const ring of poly) for (const p of ring) { if (p[1] <= cy) { if (p[1] > lo) lo = p[1]; } else if (p[1] < hi) hi = p[1]; }
      const y = (hi + lo) / 2, xs = [];
      for (const ring of poly) for (let i = 0; i < ring.length - 1; i++) {
        const a = ring[i], b = ring[i + 1];
        if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > bw) { bw = xs[i + 1] - xs[i]; best = [(xs[i] + xs[i + 1]) / 2, y]; }
    }
    return best || centroid(mp);
  }
  function segX(p1, p2, p3, p4) {
    const d = (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]);
    if (!d) return false;
    const t = ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d;
    const u = ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1;
  }
  // Validity checks that matter for footprints: closed rings of 4+ finite points, non-zero area, no self-crossing.
  function isValid(mp) {
    if (!mp || !mp.length) return false;
    for (const poly of mp) for (const r of poly) {
      if (r.length < 4 || !r.every((p) => isFinite(p[0]) && isFinite(p[1]))) return false;
      if (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1] || !ringSigned(r)) return false;
      const n = r.length - 1;
      if (n <= 400) for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        if (segX(r[i], r[i + 1], r[j], r[j + 1])) return false;
      }
    }
    return true;
  }

  // The county boundary with a banded edge index for fast point-in-polygon and edge-proximity tests.
  function regionIndex(mp) {
    const b = bbox(mp), NB = 1024, edges = [], bands = Array.from({ length: NB }, () => []);
    const h = (b[3] - b[1]) / NB || 1, band = (y) => Math.max(0, Math.min(NB - 1, Math.floor((y - b[1]) / h)));
    for (const poly of mp) for (const r of poly) for (let i = 0; i < r.length - 1; i++) {
      const a = r[i], c = r[i + 1], k = edges.length;
      edges.push([a[0], a[1], c[0], c[1]]);
      for (let j = band(Math.min(a[1], c[1])); j <= band(Math.max(a[1], c[1])); j++) bands[j].push(k);
    }
    const inside = (x, y) => {
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return false;
      let c = false;
      for (const k of bands[band(y)]) { const e = edges[k]; if ((e[1] > y) !== (e[3] > y) && x < e[0] + ((y - e[1]) * (e[2] - e[0])) / (e[3] - e[1])) c = !c; }
      return c;
    };
    const near = (fb) => {
      if (fb[2] < b[0] || fb[0] > b[2] || fb[3] < b[1] || fb[1] > b[3]) return [];
      const out = new Set();
      for (let j = band(fb[1]); j <= band(fb[3]); j++) for (const k of bands[j]) {
        const e = edges[k];
        if (Math.max(e[0], e[2]) >= fb[0] && Math.min(e[0], e[2]) <= fb[2] && Math.max(e[1], e[3]) >= fb[1] && Math.min(e[1], e[3]) <= fb[3]) out.add(k);
      }
      return [...out].map((k) => edges[k]);
    };
    return { mp, bbox: b, inside, near, area: mpArea(mp) };
  }
  function intersectsRegion(R, mp) {
    const fb = bbox(mp), ne = R.near(fb);
    if (!ne.length) return R.inside(mp[0][0][0][0], mp[0][0][0][1]);
    for (const poly of mp) for (const p of poly[0]) if (R.inside(p[0], p[1])) return true;
    for (const poly of mp) for (const r of poly) for (let i = 0; i < r.length - 1; i++) for (const e of ne) if (segX(r[i], r[i + 1], [e[0], e[1]], [e[2], e[3]])) return true;
    return false;
  }
  // shapely.intersection(footprint, region), done exactly only where it can change the result.
  function clipToRegion(R, mp, needExact) {
    const ne = R.near(bbox(mp));
    if (!ne.length) return R.inside(mp[0][0][0][0], mp[0][0][0][1]) ? mp : null;
    if (!needExact) return intersectsRegion(R, mp) ? mp : null;
    try { const out = pc.intersection(mp, R.mp); return out.length && mpArea(out) > 0 ? out : null; } catch (e) { return intersectsRegion(R, mp) ? mp : null; }
  }
  function overlapArea(a, b) { try { return mpArea(pc.intersection(a, b)); } catch (e) { return 0; } }

  /* ---------- point grid (stands in for scipy cKDTree) ---------- */
  function grid(xs, ys, cell) {
    const m = new Map(), key = (i, j) => i * 73856093 + j;
    for (let k = 0; k < xs.length; k++) {
      const kk = key(Math.floor(xs[k] / cell), Math.floor(ys[k] / cell));
      let a = m.get(kk); if (!a) m.set(kk, (a = [])); a.push(k);
    }
    const each = (x, y, r, f) => {
      const i0 = Math.floor((x - r) / cell), i1 = Math.floor((x + r) / cell), j0 = Math.floor((y - r) / cell), j1 = Math.floor((y + r) / cell), r2 = r * r;
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
        const a = m.get(key(i, j)); if (!a) continue;
        for (const k of a) { const dx = xs[k] - x, dy = ys[k] - y, d2 = dx * dx + dy * dy; if (d2 <= r2) f(k, d2); }
      }
    };
    return { each, count: (x, y, r) => { let n = 0; each(x, y, r, () => n++); return n; } };
  }
  function nearestOther(xs, ys) {
    const n = xs.length, out = new Float64Array(n).fill(Infinity);
    if (n < 2) return out;
    let cell = 1000;
    const g = grid(xs, ys, cell);
    for (let k = 0; k < n; k++) {
      for (let r = cell; ; r *= 2) {
        let best = Infinity;
        g.each(xs[k], ys[k], r, (j, d2) => { if (j !== k && d2 < best) best = d2; });
        if (best < Infinity) { out[k] = Math.sqrt(best); break; }
        if (r > 4e7) break;
      }
    }
    return out;
  }

  /* ---------- frozen rules ---------- */
  function unionFind(n, pairs) {
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    for (const [a, b] of pairs) { const ra = find(a), rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); }
    return parent.map((_, i) => find(i));
  }
  const PREFIX = { google: "g_", microsoft: "m_" };
  function clusterAndTier(rows, source, cfg) {
    if (!rows.length) return rows;
    const xs = rows.map((r) => r.x_m), ys = rows.map((r) => r.y_m), g = grid(xs, ys, cfg.cluster_distance_m), pairs = [];
    for (let i = 0; i < rows.length; i++) g.each(xs[i], ys[i], cfg.cluster_distance_m, (j) => { if (j > i) pairs.push([i, j]); });
    const roots = unionFind(rows.length, pairs), groups = new Map(), ta = cfg.tier_A;
    roots.forEach((r, i) => { let a = groups.get(r); if (!a) groups.set(r, (a = [])); a.push(i); });
    for (const idx of groups.values()) {
      const cid = PREFIX[source] + "c_" + sha1hex(idx.map((i) => rows[i].id).sort().join("|")).slice(0, 10);
      let t;
      if (idx.length < ta.min_buildings) t = "B";
      else {
        let od = 0;
        for (let a = 0; a < idx.length; a++) for (let b = a + 1; b < idx.length; b++) od = Math.max(od, axialDiff(rows[idx[a]].orientation_deg, rows[idx[b]].orientation_deg));
        const ar = idx.map((i) => rows[i].area_m2);
        t = od <= ta.max_orientation_diff_deg && Math.max(...ar) / Math.min(...ar) <= ta.max_area_ratio ? "A" : "other";
      }
      for (const i of idx) { rows[i].cluster_id = cid; rows[i].tier = t; }
    }
    return rows;
  }

  // One source through the rules. polys: [{id, mp (lon/lat)}]; allXY: metric anchors of ALL its footprints.
  async function sourceCandidates(polys, allXY, R, fwd, inv, cfg, source, wcSample, log) {
    const c = { footprints: 0, skipped_invalid_geometry: 0, barn_shaped: 0, removed_density: 0, removed_builtup: 0, landcover_no_data: 0, candidates: 0 };
    if (!polys.length) return { rows: [], counts: { footprints: 0, candidates: 0 } };
    const bl = cfg.barn_like, ex = cfg.exclude, rows = [];
    for (const p of polys) {
      const g = mapMP(p.mp, fwd);
      if (!isValid(g)) { c.skipped_invalid_geometry++; continue; }
      const clipped = clipToRegion(R, g, mpArea(g) >= bl.area_m2[0]);
      if (!clipped || !(mpArea(clipped) > 0)) continue;
      c.footprints++;
      const area = mpArea(clipped);
      if (area < bl.area_m2[0] || area > bl.area_m2[1]) continue;  // cannot be barn-shaped; skip the rectangle fit
      const m = measure(clipped);
      const barn = m.area >= bl.area_m2[0] && m.area <= bl.area_m2[1] && m.aspect >= bl.aspect_ratio_min && m.width >= bl.width_m[0] && m.width <= bl.width_m[1];
      if (!barn) continue;
      c.barn_shaped++;
      const [ax, ay] = pointOnSurface(clipped), [x, y] = centroid(clipped);
      rows.push({ id: p.id, mp: clipped, area_m2: m.area, width_m: m.width, length_m: m.length, aspect_ratio: m.aspect, orientation_deg: m.orient, rect: m.rect, ax, ay, x_m: x, y_m: y });
    }
    const r = ex.density_radius_m, dg = allXY.x.length ? grid(allXY.x, allXY.y, r) : null, km2 = Math.PI * (r / 1000) ** 2;
    const pre = rows.filter((row) => {
      const dens = (dg ? dg.count(row.ax, row.ay, r) : 1) / km2;
      if (dens > ex.density_per_km2_gt) { c.removed_density++; return false; }
      return true;
    });
    let cand = pre;
    if (pre.length) {
      const ll = pre.map((row) => inv(row.ax, row.ay));
      const wc = await wcSample(ll.map((p) => p[0]), ll.map((p) => p[1]));
      c.landcover_no_data = wc.filter((v) => v < 0).length;
      cand = pre.filter((row, i) => { if (wc[i] === ex.worldcover_class) { c.removed_builtup++; return false; } return true; });
    }
    cand.forEach((row) => (row.id = PREFIX[source] + sha1hex(String(row.id)).slice(0, 10)));
    clusterAndTier(cand, source, cfg);
    c.candidates = cand.length;
    log(`${source}: ${c.footprints.toLocaleString("en")} footprints, ${c.barn_shaped.toLocaleString("en")} barn-shaped, ` +
      `${c.removed_density} in dense areas, ${c.removed_builtup} on built-up land, ${c.candidates} candidates`);
    return { rows: cand, counts: c };
  }

  function merge(g, m, cfg) {
    let dup = 0;
    const gb = g.map((r) => bbox(r.mp)), keepM = m.filter((r) => {
      const b = bbox(r.mp), a = mpArea(r.mp);
      for (let j = 0; j < g.length; j++) {
        const o = gb[j];
        if (o[2] < b[0] || o[0] > b[2] || o[3] < b[1] || o[1] > b[3]) continue;
        if (overlapArea(r.mp, g[j].mp) > 0.05 * Math.min(a, mpArea(g[j].mp))) { dup++; return false; }
      }
      return true;
    });
    const both = g.concat(keepM).map((r) => Object.assign({}, r, { id: "s" + r.id.slice(2) }));
    clusterAndTier(both, "google", cfg);
    both.forEach((r) => (r.cluster_id = "grp_" + r.cluster_id.slice(4)));
    return { rows: both, dup };
  }

  /* ---------- scoring (build_app_data.score) ---------- */
  function pctRank(v) {
    const n = v.length, order = v.map((_, i) => i).sort((a, b) => (v[a] < v[b] ? -1 : v[a] > v[b] ? 1 : 0));
    const r = new Float64Array(n);
    order.forEach((i, k) => (r[i] = k));
    const sum = new Map(), cnt = new Map();
    for (let i = 0; i < n; i++) { sum.set(v[i], (sum.get(v[i]) || 0) + r[i]); cnt.set(v[i], (cnt.get(v[i]) || 0) + 1); }
    const d = Math.max(1, n - 1);
    return v.map((x) => sum.get(x) / cnt.get(x) / d);
  }
  const housing = (w, l) => (w > 18 ? "unclear" : l >= 90 ? "poultry" : "pig");
  function score(rows, cfg) {
    const xs = rows.map((r) => r.x_m), ys = rows.map((r) => r.y_m), area = rows.map((r) => r.area_m2), g = grid(xs, ys, 3000);
    const n1 = [], n3 = [], n10 = [], area3 = [];
    rows.forEach((r, i) => {
      n1.push(g.count(xs[i], ys[i], 1000) - 1);
      let k3 = 0, a3 = 0; g.each(xs[i], ys[i], 3000, (j) => { k3++; a3 += area[j]; });
      n3.push(k3 - 1); area3.push(a3 - area[i]);
      n10.push(g.count(xs[i], ys[i], 10000) - 1);
    });
    const nearest = Array.from(nearestOther(xs, ys));
    const gcount = new Map(); rows.forEach((r) => gcount.set(r.cluster_id, (gcount.get(r.cluster_id) || 0) + 1));
    const gsize = rows.map((r) => gcount.get(r.cluster_id));
    const W = cfg.weights;
    const parts = { n3: pctRank(n3), n10: pctRank(n10), area3: pctRank(area3), group: pctRank(gsize), close: pctRank(nearest.map((d) => -d)), size: pctRank(area) };
    const s = rows.map((_, i) => rnd(Object.keys(W).reduce((t, k) => t + W[k] * parts[k][i], 0) * 100, 1));
    const sp = pctRank(s);
    rows.forEach((r, i) => Object.assign(r, {
      n1: n1[i], n3: n3[i], n10: n10[i], area3: area3[i], nearest_m: nearest[i], group_size: gsize[i], score: s[i],
      level: cfg.levels.find(([cut]) => s[i] >= cut)[1],
      pct: Object.fromEntries(Object.keys(W).map((k) => [k, rnd(parts[k][i], 3)])), score_pct: rnd(sp[i], 3), housing: housing(r.width_m, r.length_m),
    }));
    return rows;
  }
  function roofBands(rect, width, length, orient, wallH, cfg) {
    const cx = rect.reduce((t, p) => t + p[0], 0) / 4, cy = rect.reduce((t, p) => t + p[1], 0) / 4;
    const a = (orient * Math.PI) / 180, ux = Math.cos(a), uy = Math.sin(a), vx = -uy, vy = ux;
    const rise = (width / 2) * Math.tan((cfg.roof_pitch_deg * Math.PI) / 180), N = cfg.roof_steps, out = [];
    for (let i = 0; i < N; i++) {
      const hw = (width / 2) * (1 - i / N), hl = length / 2;
      const ring = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(([sx, sy]) => [cx + sx * hl * ux + sy * hw * vx, cy + sx * hl * uy + sy * hw * vy]);
      out.push({ ring, b: wallH + (rise * i) / N, h: wallH + (rise * (i + 1)) / N });
    }
    return out;
  }

  /* ---------- pack ---------- */
  function buildPack(rows, regionMP, info, inv, cfg, counts, nDup) {
    const { key, iso3, country, name } = info, P = (x, y) => inv(x, y).map((v) => rnd(v, 7));
    const points = [], walls = [], roofs = [], levels = { Severe: 0, High: 0, Moderate: 0, Low: 0 };
    if (rows.length) score(rows, cfg);
    for (const r of rows) {
      const wallH = rnd(2.6 + 0.12 * r.width_m, 2), [lon, lat] = inv(r.x_m, r.y_m);
      const props = {
        id: `${key}:${r.id}`, level: r.level, score: rnd(r.score, 1), county: `${name}, ${country}`, county_id: key, country: iso3,
        group_id: `${key}:${r.cluster_id}`, group_size: r.group_size, pattern: { A: "Uniform row", B: "Small group", other: "Mixed group" }[r.tier],
        area_m2: Math.round(r.area_m2), length_m: rnd(r.length_m, 1), width_m: rnd(r.width_m, 1), orientation_deg: rnd(r.orientation_deg, 1),
        n1: r.n1, n3: r.n3, n10: r.n10, area3_m2: Math.round(r.area3), nearest_m: Math.round(isFinite(r.nearest_m) ? r.nearest_m : 99999),
        lat: rnd(lat, 6), lon: rnd(lon, 6), x_m: rnd(r.x_m, 2), y_m: rnd(r.y_m, 2), crs: info.crs, pct: r.pct, score_pct: r.score_pct, housing: r.housing,
      };
      levels[r.level]++;
      points.push({ type: "Feature", geometry: { type: "Point", coordinates: [props.lon, props.lat] }, properties: props });
      walls.push({ type: "Feature", geometry: fromMP(mapMP(r.mp, P)), properties: { id: props.id, level: r.level, h: wallH } });
      for (const band of roofBands(r.rect, r.width_m, r.length_m, r.orientation_deg, wallH, cfg))
        roofs.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [band.ring.map((p) => P(p[0], p[1]))] }, properties: { id: props.id, level: r.level, b: rnd(band.b, 2), h: rnd(band.h, 2) } });
    }
    const b = bbox(regionMP).map((v) => rnd(v, 6));
    const meta = {
      key, iso3, country, name, region_id: info.region_id, crs: info.crs, structures: points.length, levels, duplicates_merged: nDup,
      weights: cfg.weights, level_cuts: Object.fromEntries(cfg.levels.map(([cut, l]) => [l, cut])), sources: counts, bbox: b,
      area_km2: rnd(info.area_km2, 1), created: new Date().toISOString().replace(/\.\d+Z$/, "+00:00"),
      notes: ["Ranks and threat levels are relative to the barns in this county only.", `Google footprints limited to confidence >= ${cfg.min_confidence}.`,
        "Land cover sampled only for barn-shaped footprints outside dense areas.", "Built in the browser."],
    };
    const entry = Object.fromEntries(["key", "iso3", "country", "name", "region_id", "structures", "levels", "bbox", "created"].map((k) => [k, meta[k]]));
    const FC = (f) => ({ type: "FeatureCollection", features: f });
    return { entry, meta, structures: FC(points), walls: FC(walls), roofs: FC(roofs),
      boundary: FC([{ type: "Feature", geometry: fromMP(regionMP), properties: { id: key, name } }]) };
  }

  /* ---------- whole import, given the three data sources ---------- */
  // req: {iso3, country, region_id, name, geometry}. src: {google(region) -> {lonlat:[[lon,lat]], polys:[{id, mp}]},
  // microsoft(region) -> [{id, mp}], wcSample(lon[], lat[]) -> int[]}; all may be async.
  async function runImport(req, src, cfg, log = () => {}) {
    const t0 = Date.now(), regionMP = toMP(req.geometry);
    if (!regionMP || !regionMP.length) throw new ImportStop("The county boundary is not a polygon.");
    const R0 = regionIndex(regionMP), c = centroid(regionMP), crs = utmCrs(c[0], c[1]);
    const tr = proj4("EPSG:4326", crs.def), fwd = (x, y) => tr.forward([x, y]), inv = (x, y) => tr.inverse([x, y]);
    const R = regionIndex(mapMP(regionMP, fwd)), areaKm2 = R.area / 1e6;
    if (areaKm2 > cfg.max_area_km2) throw new ImportStop(`The county covers ${Math.round(areaKm2).toLocaleString("en")} km². Imports are limited to ${cfg.max_area_km2.toLocaleString("en")} km².`);
    const key = regionKey(req.iso3, String(req.region_id));
    const info = { key, iso3: req.iso3, country: req.country, name: req.name, region_id: String(req.region_id), crs: crs.code, area_km2: areaKm2 };
    log(`Importing ${req.name}, ${req.country} (${Math.round(areaKm2).toLocaleString("en")} km², ${crs.code})`);
    const region = { geometry: req.geometry, mp: regionMP, bbox: R0.bbox, key };  // what the data sources receive

    const gsrc = await src.google(region);
    const gxy = { x: [], y: [] };
    for (const [lo, la] of gsrc.lonlat) { const p = fwd(lo, la); gxy.x.push(p[0]); gxy.y.push(p[1]); }
    const mPolys = await src.microsoft(region);
    const mxy = { x: [], y: [] };
    for (const p of mPolys) {
      const g = mapMP(p.mp, fwd);
      if (!isValid(g) || !intersectsRegion(R, g)) continue;
      const a = pointOnSurface(g); mxy.x.push(a[0]); mxy.y.push(a[1]);
    }
    const gc = await sourceCandidates(gsrc.polys, gxy, R, fwd, inv, cfg, "google", src.wcSample, log);
    const mc = await sourceCandidates(mPolys, mxy, R, fwd, inv, cfg, "microsoft", src.wcSample, log);
    const { rows, dup } = merge(gc.rows, mc.rows, cfg);
    log(`Merged: ${rows.length} structures (${dup} duplicates between sources removed)`);
    const pack = buildPack(rows, regionMP, info, inv, cfg, { google: gc.counts, microsoft: mc.counts }, dup);
    log(`Done in ${Math.round((Date.now() - t0) / 1000)} s: ${pack.entry.structures} structures written`);
    return pack;
  }

  return { ImportStop, runImport, utmCrs, regionKey, sha1hex, toMP, measure, pointOnSurface, mrr, pctRank, isValid };
});
