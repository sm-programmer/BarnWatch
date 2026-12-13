/* County import, network part. Runs in a Web Worker so the map stays responsive.
 * Talks to Google Earth Engine directly with the user's key (the key goes only to Google),
 * and reads Microsoft footprints through the site's /ms/ proxy (Microsoft's server does not
 * allow cross-site reads; see netlify.toml and scripts/serve.py). The key is never stored.
 * In:  {req: {iso3, country, region_id, name, geometry}, auth: {sa} | {token, project}}
 * Out: {type: "log", line} ... then {type: "done", pack} or {type: "error", message} */
importScripts("vendor/proj4.js", "vendor/polygon-clipping.js", "import-core.js");
const { ImportStop, runImport, sha1hex } = self.BWCore;

const EE = "https://earthengine.googleapis.com/v1/";
const MS_HOST = "https://minedbuildings.z5.web.core.windows.net/";
const MS_BASE = new URL("ms/", self.location.href).href;
const SCOPES = "https://www.googleapis.com/auth/earthengine https://www.googleapis.com/auth/cloud-platform";
const log = (line) => self.postMessage({ type: "log", line });
const fmt = (n) => n.toLocaleString("en");

/* ---------- key -> access token ---------- */
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlStr = (s) => b64url(new TextEncoder().encode(s));
async function serviceAccountToken(sa) {
  if (sa.type !== "service_account" || !sa.client_email || !sa.private_key) throw new ImportStop("The key file is not a Google Cloud service-account JSON key.");
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  let key;
  try { key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]); }
  catch (e) { throw new ImportStop("The private key in the key file could not be read. Download a new JSON key."); }
  const now = Math.floor(Date.now() / 1000);
  const body = b64urlStr(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." +
    b64urlStr(JSON.stringify({ iss: sa.client_email, scope: SCOPES, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: body + "." + b64url(sig) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new ImportStop(`Google refused the key: ${j.error_description || j.error || "HTTP " + r.status}.`);
  return j.access_token;
}

/* ---------- Earth Engine REST ---------- */
function eeClient(token, project) {
  const call = async (path, body) => {
    const r = await fetch(`${EE}projects/${encodeURIComponent(project)}/${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "x-goog-user-project": project },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new ImportStop(`Earth Engine refused the request: ${((j.error && j.error.message) || "HTTP " + r.status).slice(0, 300)}`);
    return j;
  };
  const compute = async (value) => (await call("value:compute", { expression: { result: "0", values: { 0: value } } })).result;
  // Same as getDownloadURL in the Python client: make a table, then read it (that URL needs no key).
  // value: the result expression, or a values map {0: result, 1: ...} when it refers to other nodes.
  const download = async (value, fileFormat, selectors) => {
    const values = value[0] ? value : { 0: value };
    const t = await call("tables", { expression: { result: "0", values }, fileFormat, selectors });
    const r = await fetch(`${EE}${t.name}:getFeatures`);
    if (!r.ok) throw new ImportStop(`Download failed with HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.text();
  };
  return { compute, download };
}
// Expressions in the same form the Python client sends (checked against ee.serializer).
const C = (v) => ({ constantValue: v });
const F = (name, args) => ({ functionInvocationValue: { functionName: name, arguments: args } });
const geomExpr = (g) => F(g.type === "MultiPolygon" ? "GeometryConstructors.MultiPolygon" : "GeometryConstructors.Polygon", { coordinates: C(g.coordinates) });
function buildingsExpr(geometry, minConfidence) {
  const table = F("Collection.loadTable", { tableId: C("GOOGLE/Research/open-buildings/v3/polygons") });
  const inCounty = F("Collection.filter", { collection: table,
    filter: F("Filter.intersects", { leftField: C(".all"), rightValue: F("Feature", { geometry: geomExpr(geometry) }) }) });
  return F("Collection.filter", { collection: inCounty,
    filter: F("Filter.not", { filter: F("Filter.lessThan", { leftField: C("confidence"), rightValue: C(minConfidence) }) }) });
}

async function googleFootprints(ee, region, rules) {
  const fc = buildingsExpr(region.geometry, rules.min_confidence);
  const n = await ee.compute(F("Collection.size", { collection: fc }));
  log(`Google buildings in the county area: ${fmt(n)}`);
  if (!n) return { lonlat: [], polys: [] };
  if (n > rules.max_google_buildings) throw new ImportStop(`${fmt(n)} buildings is too many for one import. Pick a smaller county.`);
  log("Downloading building positions...");
  const centroids = { functionInvocationValue: { functionName: "Collection.map", arguments: {
    collection: fc,
    baseAlgorithm: { functionDefinitionValue: { argumentNames: ["_MAPPING_VAR_0_0"], body: "1" } } } } };
  const feature = F("Feature", { metadata: { dictionaryValue: { values: { c: F("Geometry.coordinates", {
    geometry: F("Geometry.centroid", { geometry: F("Feature.geometry", { feature: { argumentReference: "_MAPPING_VAR_0_0" } }), maxError: F("ErrorMargin", { value: C(1) }) }) }) } } } });
  const t = await ee.download({ 0: centroids, 1: feature }, "CSV", ["c"]);
  const lonlat = [];
  for (const m of t.matchAll(/\[\s*(-?[\d.eE+-]+)\s*,\s*(-?[\d.eE+-]+)\s*\]/g)) lonlat.push([Number(m[1]), Number(m[2])]);
  const [a0, a1] = rules.google_area_band_m2;
  const big = F("Collection.filter", { collection: fc, filter: F("Filter.rangeContains", { field: C("area_in_meters"), minValue: C(a0), maxValue: C(a1) }) });
  log("Downloading barn-sized outlines...");
  const gj = JSON.parse(await ee.download(big, "GEO_JSON", ["full_plus_code", ".geo"]));
  const feats = gj.features || [], missing = feats.filter((f) => !f.geometry).length;
  if (missing) throw new ImportStop(`Earth Engine returned ${missing} of ${feats.length} building outlines without a shape.`);
  const polys = feats.map((f) => ({ id: (f.properties && f.properties.full_plus_code) || sha1hex(JSON.stringify(f.geometry)), mp: self.BWCore.toMP(f.geometry) })).filter((p) => p.mp);
  log(`Google: ${fmt(lonlat.length)} positions, ${fmt(polys.length)} barn-sized outlines`);
  return { lonlat, polys };
}

function worldcoverSampler(ee) {
  const image = F("Image.select", { bandSelectors: C(["Map"]), input: F("Collection.first", { collection: F("ImageCollection.load", { id: C("ESA/WorldCover/v200") }) }) });
  return async (lon, lat) => {
    const vals = new Array(lon.length).fill(-1), jobs = [];
    for (let s = 0; s < lon.length; s += 500) jobs.push(s);
    const run = async (s) => {
      const feats = [];
      for (let i = s; i < Math.min(s + 500, lon.length); i++)
        feats.push(F("Feature", { geometry: F("GeometryConstructors.Point", { coordinates: C([lon[i], lat[i]]) }), metadata: C({ i }) }));
      const res = await ee.compute(F("Image.reduceRegions", { image, collection: F("Collection", { features: { arrayValue: { values: feats } } }), reducer: F("Reducer.first", {}), scale: C(10) }));
      for (const f of res.features || []) if (f.properties && f.properties.first != null) vals[f.properties.i] = Math.trunc(f.properties.first);
    };
    for (let k = 0; k < jobs.length; k += 4) await Promise.all(jobs.slice(k, k + 4).map(run));
    log(`Land cover sampled at ${fmt(lon.length)} points`);
    return vals;
  };
}

/* ---------- Microsoft footprints ---------- */
function tileXY(lon, lat, z) {
  const n = 2 ** z, la = Math.max(-85.051129, Math.min(85.051129, lat)) * Math.PI / 180;
  const x = Math.floor(((lon + 180) / 360) * n), y = Math.floor(((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * n);
  return [Math.max(0, Math.min(n - 1, x)), Math.max(0, Math.min(n - 1, y))];
}
function quadkeys([w, s, e, n], z = 9) {
  const [x0, y0] = tileXY(w, n, z), [x1, y1] = tileXY(e - 1e-11, s + 1e-11, z), out = new Set();
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
    let q = "";
    for (let i = z; i > 0; i--) { const m = 1 << (i - 1); q += ((x & m) ? 1 : 0) + ((y & m) ? 2 : 0); }
    out.add(q);
  }
  return out;
}
// Lines of a response that may be gzip (raw .gz bytes) or plain text: sniff the first bytes.
async function* lines(resp) {
  const rd = resp.body.getReader(), first = await rd.read();
  const gz = !!first.value && first.value[0] === 0x1f && first.value[1] === 0x8b;
  let pending = first;
  const stream = new ReadableStream({
    async pull(c) {
      const r = pending || (await rd.read());
      pending = null;
      if (r.done) c.close(); else c.enqueue(r.value);
    },
    cancel(reason) { return rd.cancel(reason); },
  });
  yield* split(gz ? stream.pipeThrough(new DecompressionStream("gzip")) : stream);
}
async function* split(stream) {
  const rd = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    buf += value;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { yield buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1); }
  }
  if (buf.trim()) yield buf.replace(/\r$/, "");
}
async function microsoftFootprints(region) {
  const [w, s, e, n] = region.bbox, qks = quadkeys(region.bbox);
  const r = await fetch(MS_BASE + "global-buildings/dataset-links.csv");
  if (!r.ok) throw new ImportStop(`Microsoft's footprint index could not be read (HTTP ${r.status}). The site's /ms/ proxy may be missing.`);
  const seenUrl = new Set(), tiles = [];
  for (const row of (await r.text()).split("\n").slice(1)) {
    const [loc, qk, url, size] = row.trim().split(",");
    if (url && qks.has(qk) && !seenUrl.has(url)) { seenUrl.add(url); tiles.push({ loc, qk, url, size }); }
  }
  log(`Microsoft tiles over the county: ${tiles.length}`);
  const out = [], seen = new Set();
  for (const t of tiles) {
    log(`Downloading Microsoft tile ${t.qk} (${t.loc}, ${t.size})...`);
    const resp = await fetch(t.url.replace(MS_HOST, MS_BASE));
    if (!resp.ok) throw new ImportStop(`Microsoft tile ${t.qk} failed with HTTP ${resp.status}.`);
    for await (const line of lines(resp)) {
      if (!line) continue;
      const k = line.indexOf("[[[");  // first coordinate, read without parsing the whole line
      if (k < 0) continue;
      const m = /^\[\[\[\s*(-?[\d.eE+-]+)\s*,\s*(-?[\d.eE+-]+)/.exec(line.slice(k, k + 80));
      if (!m) continue;
      const x = Number(m[1]), y = Number(m[2]);
      if (!(w - 0.01 <= x && x <= e + 0.01 && s - 0.01 <= y && y <= n + 0.01)) continue;
      const g = JSON.parse(line).geometry, mp = self.BWCore.toMP(g);
      if (!mp) continue;
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const p of mp[0][0]) { bx0 = Math.min(bx0, p[0]); by0 = Math.min(by0, p[1]); bx1 = Math.max(bx1, p[0]); by1 = Math.max(by1, p[1]); }
      if (bx1 < w || bx0 > e || by1 < s || by0 > n) continue;
      const h = sha1hex(line);
      if (!seen.has(h)) { seen.add(h); out.push({ id: h, mp }); }
    }
  }
  log(`Microsoft: ${fmt(out.length)} footprints near the county`);
  return out;
}

// For tests (tests/js/worker_check.cjs); the page only uses the message interface below.
self.BWNet = { serviceAccountToken, eeClient, buildingsExpr, googleFootprints, worldcoverSampler, microsoftFootprints, quadkeys, geomExpr, F, C };

/* ---------- run ---------- */
self.onmessage = async (ev) => {
  let { req, auth } = ev.data;
  try {
    const rules = await (await fetch(new URL("data/world/rules.json", self.location.href))).json();
    let token, project;
    if (auth.sa) { project = auth.project || auth.sa.project_id; token = await serviceAccountToken(auth.sa); }
    else { project = auth.project; token = auth.token; }
    auth = null; ev = null;  // drop the key; only the short-lived token is kept for this run
    if (!project) throw new ImportStop("No Google Cloud project ID. Enter it in the import panel.");
    const ee = eeClient(token, project);
    try { await ee.compute(C(1)); }
    catch (e) { throw new ImportStop(String(e.message).replace("refused the request", "refused the key")); }
    log("Earth Engine key accepted");
    const src = { google: (region) => googleFootprints(ee, region, rules), microsoft: microsoftFootprints, wcSample: worldcoverSampler(ee) };
    const pack = await runImport(req, src, rules, log);
    self.postMessage({ type: "done", pack });
  } catch (e) {
    const msg = e instanceof ImportStop ? e.message
      : e instanceof TypeError && /fetch|network/i.test(e.message) ? "A download failed. Check the connection and try again."
        : `${e.name || "Error"}: ${String(e.message || e).slice(0, 300)}`;
    self.postMessage({ type: "error", message: msg });
  }
};
