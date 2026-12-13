// node tests/js/worker_check.cjs <mode> [args]: exercises viewer/import-worker.js outside a browser.
//   expr <geometry.json>          print the Earth Engine requests the importer sends (fetch is recorded, not sent)
//   jwt                           sign a service-account token request with a throwaway key; print whether it verifies
//   ms <feature.json> <base-url>  download Microsoft footprints for a county through <base-url>/ms/ and print the count
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const VIEWER = path.join(__dirname, "..", "..", "viewer");
const [mode, a1, a2] = process.argv.slice(2);

globalThis.self = globalThis;
globalThis.importScripts = (...files) => files.forEach((f) => {
  const m = require(path.join(VIEWER, f));
  if (f.includes("proj4")) globalThis.proj4 = m;
  else if (f.includes("polygon-clipping")) globalThis.polygonClipping = m;
  else if (f.includes("import-core")) globalThis.BWCore = m;
});
globalThis.location = { href: (mode === "ms" ? a2 : "http://localhost:8000") + "/import-worker.js" };
globalThis.postMessage = (m) => { if (m.type === "log") process.stderr.write(m.line + "\n"); };
const realFetch = globalThis.fetch;
const sent = [];
if (mode !== "ms") globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  const body = opt.body instanceof URLSearchParams ? Object.fromEntries(opt.body) : opt.body ? JSON.parse(opt.body) : null;
  sent.push({ url, method: opt.method || "GET", headers: opt.headers || {}, body });
  const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
  if (url.includes("oauth2.googleapis.com")) return json({ access_token: "test-token" });
  if (url.endsWith("value:compute")) {
    const v = body.expression.values["0"];
    if (v.functionInvocationValue && v.functionInvocationValue.functionName === "Collection.size") return json({ result: 3 });
    return json({ result: { type: "FeatureCollection", features: [{ properties: { i: 0, first: 40 } }, { properties: { i: 1 } }] } });
  }
  if (url.endsWith("/tables")) return json({ name: "projects/p/tables/t" + sent.length });
  if (url.endsWith(":getFeatures")) {
    const prev = sent[sent.length - 2].body;
    if (prev.fileFormat === "CSV") return { ok: true, text: async () => 'system:index,c\n0,"[-55.5,-26.1]"\n1,"[-55.4,-26.2]"\n' };
    return { ok: true, text: async () => JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", properties: { full_plus_code: "X" }, geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } }] }) };
  }
  throw new Error("unexpected fetch " + url);
};

require(path.join(VIEWER, "import-worker.js"));
const N = globalThis.BWNet;
const rules = JSON.parse(fs.readFileSync(path.join(VIEWER, "data", "world", "rules.json"), "utf8"));

(async () => {
  if (mode === "expr") {
    const geometry = JSON.parse(fs.readFileSync(a1, "utf8"));
    const ee = N.eeClient("tok", "proj-1");
    const g = await N.googleFootprints(ee, { geometry, bbox: [0, 0, 1, 1] }, rules);
    const wc = await N.worldcoverSampler(ee)([1.5, 1.6], [2.5, 2.6]);
    const ee_calls = sent.filter((s) => s.method === "POST").map((s) => ({ url: s.url, auth: s.headers.Authorization, project: s.headers["x-goog-user-project"], body: s.body }));
    process.stdout.write(JSON.stringify({ calls: ee_calls, positions: g.lonlat, outlines: g.polys.length, wc }));
  } else if (mode === "jwt") {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sa = { type: "service_account", project_id: "p", client_email: "svc@p.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };
    const tok = await N.serviceAccountToken(sa);
    const jwt = sent[0].body.assertion, [h, c, s] = jwt.split(".");
    const ok = crypto.verify("RSA-SHA256", Buffer.from(h + "." + c), publicKey, Buffer.from(s, "base64url"));
    process.stdout.write(JSON.stringify({ token: tok, verified: ok, grant: sent[0].body.grant_type, header: JSON.parse(Buffer.from(h, "base64url")),
      claims: JSON.parse(Buffer.from(c, "base64url")), url: sent[0].url }));
  } else if (mode === "ms") {
    const f = JSON.parse(fs.readFileSync(a1, "utf8"));
    const mp = globalThis.BWCore.toMP(f.geometry), b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const poly of mp) for (const p of poly[0]) { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); }
    const t0 = Date.now(), out = await N.microsoftFootprints({ geometry: f.geometry, bbox: b });
    process.stdout.write(JSON.stringify({ count: out.length, seconds: (Date.now() - t0) / 1000, ids: out.map((o) => o.id).sort() }));
  }
})().catch((e) => { process.stderr.write(String(e.stack || e)); process.exit(1); });
void realFetch;
