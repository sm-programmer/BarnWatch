/* Farm Finder viewer. Every number shown is read from files in data/. */
(function () {
  "use strict";
  const F = window.FFFormat, Q = window.FFQuery;
  const P = Q.setupProj(window.proj4);
  const SRC = ["google", "microsoft"], TIERS = ["A", "B", "other"];
  const $ = (id) => document.getElementById(id);
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const COLOR = { google: css("--google"), microsoft: css("--microsoft") };
  const HI = { google: css("--google-hi"), microsoft: css("--microsoft-hi") };
  const params = new URLSearchParams(location.search);

  const S = {
    mode: params.get("mode") === "restricted" ? "restricted" : "public",
    summary: null, integrity: null, grid: null, props: {}, errors: {}, index: {},
    visible: { sources: { google: true, microsoft: true }, tiers: { A: true, B: true, other: true } },
    point: null, isExample: true, sort: { k: "dist", dir: 1 }, selected: null,
    publicSrc: "google", res: null, fallback: false, status: [],
  };

  /* ---------- map ---------- */
  const map = L.map("map", { zoomControl: false, attributionControl: false, zoomSnap: 0.1 });
  L.control.zoom({ position: "topright" }).addTo(map);
  L.control.scale({ imperial: false, position: "bottomright", maxWidth: 160 }).addTo(map);
  map.createPane("qpane").style.zIndex = 470;
  const zoomClass = () => {
    const hi = map.getZoom() >= 14;
    map.getContainer().classList.toggle("z-high", hi);
    map.getContainer().classList.toggle("z-low", !hi);
  };
  map.on("zoomend", zoomClass);

  async function getJSON(url) {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(url + ": HTTP " + r.status);
    return r.json();
  }
  const addStatus = (cls, text) => S.status.push({ cls, text });
  function renderStatus() {
    $("status").innerHTML = S.status.map((s) => `<span class="${s.cls}">${F.esc(s.text)}</span>`).join("");
  }

  function boxBounds() {
    const b = S.summary && S.summary.box_wgs84;
    return b ? L.latLngBounds([b.south, b.west], [b.north, b.east]) : null;
  }
  function inBox(lat, lon) {
    const b = S.summary.box_wgs84;
    return lat >= b.south && lat <= b.north && lon >= b.west && lon <= b.east;
  }
  function fit(bounds) {
    if (!bounds || !bounds.isValid()) return;
    const narrow = window.innerWidth < 1280;
    map.fitBounds(bounds, { paddingTopLeft: [narrow ? 20 : 400, 100], paddingBottomRight: [40, 40], animate: false });
  }

  /* ---------- top bar, method ---------- */
  function setupTop() {
    const s = S.summary;
    $("run-date").textContent = s ? "Run " + s.run_date : "";
    const r = S.mode === "restricted";
    $("mode-tag").hidden = !r;
    $("mode-link").textContent = r ? "Public mode" : "Restricted demo mode";
    $("mode-link").href = r ? "?" : "?mode=restricted";
  }

  function renderMethod() {
    const s = S.summary;
    if (!s) { $("method").innerHTML = "<li>Summary file not loaded. Method details are unavailable.</li>"; return; }
    const li = (t) => `<li>${t}</li>`;
    const pr = s.precision.status === "MEASURED"
      ? `Precision: <span class="v">${F.two(s.precision.value)}</span> on ${F.int(s.precision.n)} checked candidates.`
      : "Precision: not measured.";
    const ev = Object.entries(s.evidence).map(([k, v]) => `${k.replace(/_/g, " ")}: ${v === "NOT_RUN" ? "not run" : v}`).join(". ");
    $("method").innerHTML = s.rule_summary.map((r) => li(F.esc(r))).join("") +
      li("Releases: " + Object.values(s.releases).map((r) => `<span class="v">${F.esc(r)}</span>`).join(", ") + ".") +
      li(`Config hash: <span class="mono v">${F.esc(s.config_sha256.slice(0, 12))}</span>. Projection: ${F.esc(s.crs)}.`) +
      li(pr) + li(F.esc(ev) + ".") +
      li("Licences: " + Object.entries(s.licences).map(([k, v]) => `${k} ${v.toLowerCase()}`).join(", ") + ".") +
      li("Public mode shows only 10 km cell counts. Restricted demo mode shows precise locations. This split is a proposed safeguard, not an established standard.");
  }

  /* ---------- swatches and toggles ---------- */
  const swatch = (kind, c) => {
    const st = { A: `fill="${c}" fill-opacity=".35" stroke="${c}"`, B: `fill="none" stroke="${c}"`,
      other: `fill="none" stroke="${css("--other")}" stroke-dasharray="3 2"`,
      hatch: `fill="url(#hatch-sw)" stroke="${css("--muted")}"` }[kind];
    return `<svg width="22" height="12" viewBox="0 0 22 12"><defs><pattern id="hatch-sw" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" stroke="${css("--muted")}" stroke-width="1.2"/></pattern></defs><rect x="1" y="2" width="20" height="8" rx="1" ${st}/></svg>`;
  };
  const checkSvg = '<svg width="14" height="14" viewBox="0 0 14 14"><rect x=".5" y=".5" width="13" height="13" rx="3" fill="none" stroke="currentColor"/><path class="on" d="M3.5 7.2l2.3 2.3 4.7-5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  function toggleBtn(label, pressed, dotColor, onClick, disabled) {
    const b = document.createElement("button");
    b.className = "tg";
    b.setAttribute("aria-pressed", String(pressed));
    b.innerHTML = checkSvg + (dotColor ? `<span class="dot" style="--c:${dotColor}"></span>` : "") + F.esc(label);
    if (disabled) { b.disabled = true; b.setAttribute("aria-pressed", "false"); b.title = "Data file failed to load"; }
    b.addEventListener("click", () => { const v = b.getAttribute("aria-pressed") !== "true"; b.setAttribute("aria-pressed", String(v)); onClick(v); });
    return b;
  }

  /* ---------- restricted mode ---------- */
  function buildSource(src) {
    const paneName = "p-" + src;
    const pane = map.createPane(paneName);
    pane.classList.add("src-pane");
    pane.style.zIndex = src === "google" ? 450 : 451;
    const rend = L.svg({ pane: paneName, padding: 0.5 });
    const grp = L.layerGroup().addTo(map);
    for (const p of S.props[src]) {
      const f = S.feats[src][p.id];
      const t = p.tier;
      const base = {
        pane: paneName, renderer: rend, weight: 1, color: t === "other" ? css("--other") : HI[src],
        fill: t === "A", fillColor: COLOR[src], fillOpacity: t === "A" ? 0.35 : 0,
      };
      const cls = `fp tier-${t} src-${src}`;
      const poly = L.geoJSON(f, Object.assign({}, base, { style: () => Object.assign({}, base, { className: cls + " fp-poly" }) }));
      const dot = L.circleMarker([p.lat, p.lon], Object.assign({}, base, { radius: t === "A" ? 4 : 3.5, className: cls + " fp-dot" }));
      for (const l of [poly, dot]) {
        l.on("click", (e) => { L.DomEvent.stopPropagation(e); select(src, p.id, false); });
        grp.addLayer(l);
      }
      S.index[src + ":" + p.id] = { p, poly, dot, src };
    }
  }

  let ring = null, marker = null, ringRaf = 0;
  function ringLatLngs(x, y, r) {
    const out = [];
    for (let i = 0; i < 120; i++) {
      const a = (i / 120) * 2 * Math.PI;
      const ll = P.toLonLat(x + r * Math.cos(a), y + r * Math.sin(a));
      out.push([ll[1], ll[0]]);
    }
    return out;
  }
  function drawRing(animate) {
    const { x, y } = S.point;
    const R = radiusKm() * 1000;
    if (!ring) ring = L.polygon(ringLatLngs(x, y, R), { className: "ring", interactive: false }).addTo(map);
    cancelAnimationFrame(ringRaf);
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!animate || reduce) { ring.setLatLngs(ringLatLngs(x, y, R)); return; }
    const t0 = performance.now(), ms = 340;
    const step = (t) => {
      const k = Math.min(1, (t - t0) / ms);
      ring.setLatLngs(ringLatLngs(x, y, Math.max(1, R * (1 - Math.pow(1 - k, 3)))));
      if (k < 1) ringRaf = requestAnimationFrame(step);
    };
    ringRaf = requestAnimationFrame(step);
  }

  const radiusKm = () => Number($("radius").value);

  function setPoint(lat, lon, isExample) {
    const xy = P.toXY(lon, lat);
    S.point = { lat, lon, x: xy[0], y: xy[1] };
    S.isExample = isExample;
    if (!marker) marker = L.circleMarker([lat, lon], { pane: "qpane", radius: 5, className: "qpoint", interactive: false }).addTo(map);
    marker.setLatLng([lat, lon]);
    marker.unbindTooltip();
    if (isExample) marker.bindTooltip("Example point", { permanent: true, direction: "right", offset: [8, 0], className: "pt-label" }).openTooltip();
    $("point-label").textContent = isExample ? "Example point" : "Query point";
    $("point-coords").textContent = `${F.coord(lat)}, ${F.coord(lon)}`;
    drawRing(true);
    runQuery(true);
  }

  function runQuery(fresh) {
    if (!S.point) return;
    S.res = Q.query(S.props, S.point.x, S.point.y, radiusKm(), S.visible);
    renderResults(fresh);
  }

  function ringOutside() {
    const ll = ringLatLngs(S.point.x, S.point.y, radiusKm() * 1000);
    return ll.some(([lat, lon]) => !inBox(lat, lon));
  }

  function renderResults(fresh) {
    const km = radiusKm();
    const notes = [];
    const outside = !inBox(S.point.lat, S.point.lon);
    const hiddenS = SRC.filter((s) => !S.visible.sources[s]).map(F.srcLabel);
    const hiddenT = TIERS.filter((t) => !S.visible.tiers[t]).map(F.tierLabel);
    const allOff = hiddenS.length === SRC.length || hiddenT.length === TIERS.length;
    if (outside) notes.push(["warn", "Outside the study box. No data here, results are not meaningful."]);
    else if (ringOutside()) notes.push(["warn", "Ring extends beyond the study box."]);
    if (allOff) notes.push(["warn", "All layers are hidden. Turn on at least one source and one tier to see results."]);
    else if (hiddenS.length || hiddenT.length) notes.push(["", `Hidden: ${hiddenS.concat(hiddenT).join(", ")}. Results cover visible layers only.`]);
    const loaded = SRC.filter((s) => S.props[s] && S.visible.sources[s]);
    if (!outside && !allOff && loaded.length && loaded.every((s) => S.res[s].count === 0)) {
      notes.push(["", `0 candidates within ${km} km. This does not mean there are no farms: candidates come from two footprint sources, after exclusions that removed most footprints.`]);
    }
    $("result-notes").innerHTML = notes.map(([c, t]) => `<p class="${c}">${F.esc(t)}</p>`).join("");
    $("results-title").textContent = `Results within ${km} km`;

    const cols = $("cols");
    cols.innerHTML = SRC.map((s) => `<div class="col" style="--c:${COLOR[s]}" id="col-${s}"><div class="src">${F.srcLabel(s)}</div></div>`).join("");
    for (const s of SRC) {
      const col = $("col-" + s);
      const r = S.res[s];
      if (S.errors[s]) { col.insertAdjacentHTML("beforeend", `<div class="msg err">Data file failed to load.<br><span class="mono">${F.esc(S.errors[s])}</span></div>`); continue; }
      if (!r || r.hidden) { col.insertAdjacentHTML("beforeend", '<div class="msg">Hidden.</div>'); continue; }
      if (outside || allOff) { col.insertAdjacentHTML("beforeend", '<div class="msg">No counts.</div>'); continue; }
      col.insertAdjacentHTML("beforeend",
        `<div class="big" data-v="${fresh ? 0 : r.count}">${F.int(fresh ? 0 : r.count)}</div>` +
        `<div class="sub">${r.count === 1 ? "candidate" : "candidates"} in ${F.int(r.groups)} ${r.groups === 1 ? "group" : "groups"}</div>` +
        `<dl><dt>Footprint area m2</dt><dd>${F.int(r.area_m2)}</dd><dt>Nearest candidate km</dt><dd>${F.km(r.nearest_m)}</dd></dl>`);
      F.tick(col.querySelector(".big"), r.count, F.int);
    }
    renderTable(fresh && !outside);
  }

  function tableRows() {
    if (!S.res || !inBox(S.point.lat, S.point.lon)) return [];
    const rows = [];
    for (const s of SRC) if (S.res[s] && !S.res[s].hidden) for (const r of S.res[s].rows) rows.push(r);
    const key = { source: (r) => r.p.source, tier: (r) => r.p.tier, area: (r) => r.p.area_m2, aspect: (r) => r.p.aspect_ratio, dist: (r) => r.d }[S.sort.k];
    return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.d - b.d) * S.sort.dir);
  }

  function renderTable(fade) {
    const rows = tableRows();
    const tb = $("rows");
    tb.innerHTML = rows.map((r) => {
      const p = r.p;
      const sel = S.selected === p.source + ":" + p.id ? " class=\"sel\"" : "";
      return `<tr data-key="${p.source}:${p.id}"${sel}><td><span class="dot" style="--c:${COLOR[p.source]}" title="${F.srcLabel(p.source)}"></span></td>` +
        `<td>${F.tierLabel(p.tier)}</td><td class="num">${F.int(p.area_m2)}</td><td class="num">${F.one(p.aspect_ratio)}</td><td class="num">${F.km(r.d)}</td></tr>`;
    }).join("");
    tb.classList.remove("fade");
    if (fade) { void tb.offsetWidth; tb.classList.add("fade"); }
    document.querySelectorAll("#results th").forEach((th) => {
      if (th.dataset.k === S.sort.k) th.setAttribute("aria-sort", S.sort.dir > 0 ? "ascending" : "descending");
      else th.removeAttribute("aria-sort");
    });
    $("download").disabled = rows.length === 0;
  }

  function select(src, id, pan) {
    if (S.selected) {
      const old = S.index[S.selected];
      if (old) eachPath(old, (el) => el.classList.remove("selected"));
    }
    const it = S.index[src + ":" + id];
    if (!it) return;
    S.selected = src + ":" + id;
    eachPath(it, (el) => el.classList.add("selected"));
    if (it.dot.bringToFront) it.dot.bringToFront();
    const p = it.p;
    const row = (k, v, mono) => `<dt>${k}</dt><dd${mono ? ' class="mono"' : ""}>${v}</dd>`;
    $("card-body").innerHTML = `<div class="head" style="--c:${COLOR[src]}">${F.srcLabel(src)} candidate, ${F.tierLabel(p.tier)}</div><dl>` +
      row("Id", F.esc(p.id), true) + row("Group", F.esc(p.cluster_id), true) +
      row("Area", F.int(p.area_m2) + " m2") + row("Width", F.one(p.width_m) + " m") + row("Length", F.one(p.length_m) + " m") +
      row("Aspect", F.one(p.aspect_ratio)) + row("Orientation", F.deg(p.orientation_deg) + " (axial)") +
      row("Location", `${F.coord(p.lat)}, ${F.coord(p.lon)}`, true) + "</dl>";
    $("card").hidden = false;
    document.querySelectorAll("#rows tr").forEach((tr) => tr.classList.toggle("sel", tr.dataset.key === S.selected));
    if (pan) map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15));
  }
  function eachPath(it, fn) {
    if (it.dot._path) fn(it.dot._path);
    it.poly.eachLayer((l) => l._path && fn(l._path));
  }
  function clearSelection() {
    if (S.selected && S.index[S.selected]) eachPath(S.index[S.selected], (el) => el.classList.remove("selected"));
    S.selected = null;
    $("card").hidden = true;
    document.querySelectorAll("#rows tr.sel").forEach((tr) => tr.classList.remove("sel"));
  }

  function downloadCSV() {
    const head = ["id", "source", "tier", "cluster_id", "area_m2", "width_m", "length_m", "aspect_ratio", "orientation_deg", "lat", "lon", "distance_km"];
    const lines = [head.join(",")].concat(tableRows().map((r) => head.map((k) => (k === "distance_km" ? (r.d / 1000).toFixed(3) : r.p[k] == null ? "" : r.p[k])).join(",")));
    const meta = `# query lat ${S.point.lat.toFixed(6)} lon ${S.point.lon.toFixed(6)} radius_km ${radiusKm()}; candidates, not farms; sources not deduplicated`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([meta + "\n" + lines.join("\n") + "\n"], { type: "text/csv" }));
    a.download = `farmfinder_candidates_${radiusKm()}km.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function restrictedLayers() {
    const st = $("source-toggles");
    for (const s of SRC) {
      st.appendChild(toggleBtn(F.srcLabel(s), !S.errors[s], COLOR[s], (v) => {
        S.visible.sources[s] = v;
        map.getPane("p-" + s) && map.getPane("p-" + s).classList.toggle("off", !v);
        runQuery(false);
      }, !!S.errors[s]));
      if (S.errors[s]) S.visible.sources[s] = false;
    }
    const tt = $("tier-toggles");
    for (const t of TIERS) {
      tt.appendChild(toggleBtn(F.tierLabel(t), true, null, (v) => {
        S.visible.tiers[t] = v;
        map.getContainer().classList.toggle("hide-" + t, !v);
        runQuery(false);
      }));
    }
    $("legend").innerHTML = TIERS.map((t) => `<div class="row">${swatch(t, COLOR.google)}${swatch(t, COLOR.microsoft)}<span>${F.tierLabel(t)}: ${{ A: "filled", B: "outline only", other: "dashed grey" }[t]}</span></div>`).join("") +
      `<div class="row"><svg width="22" height="12" viewBox="0 0 22 12"><circle cx="11" cy="6" r="5" fill="none" stroke="${css("--accent")}"/></svg><span>Query ring</span></div>`;
  }

  function startRestricted() {
    S.feats = {};
    for (const s of SRC) {
      if (!S.props[s]) continue;
      S.feats[s] = {};
      for (const f of S.props[s]) S.feats[s][f.properties.id] = f;
      S.props[s] = S.props[s].map((f) => f.properties);
      buildSource(s);
    }
    for (const s of SRC) if (!S.props[s]) addStatus("err", `${F.srcLabel(s)} candidates failed to load. Results for ${F.srcLabel(s)} are not shown.`);
    restrictedLayers();
    map.on("click", (e) => setPoint(e.latlng.lat, e.latlng.lng, false));
    $("radius").addEventListener("input", () => { $("radius-val").textContent = radiusKm(); drawRing(false); runQuery(false); });
    $("reset").addEventListener("click", () => {
      $("radius").value = $("radius").defaultValue;
      $("radius-val").textContent = radiusKm();
      const ex = S.summary.example_point;
      setPoint(ex.lat, ex.lon, true);
    });
    document.querySelectorAll("#results th").forEach((th) => th.addEventListener("click", () => {
      const k = th.dataset.k;
      S.sort = { k, dir: S.sort.k === k ? -S.sort.dir : 1 };
      renderTable(false);
    }));
    $("rows").addEventListener("click", (e) => {
      const tr = e.target.closest("tr");
      if (tr) { const [s, id] = tr.dataset.key.split(":"); select(s, id, true); }
    });
    $("download").addEventListener("click", downloadCSV);
    fit(boxBounds());
    zoomClass();
    const ex = S.summary.example_point;
    setPoint(ex.lat, ex.lon, S.summary.example_point_is_box_centre !== false);
  }

  /* ---------- public mode ---------- */
  let gridLayer = null, gridRend = null, cellSel = null;
  function quantBreaks(vals) {
    const v = vals.slice().sort((a, b) => a - b);
    if (!v.length) return [];
    const q = (k) => v[Math.min(v.length - 1, Math.floor(k * v.length))];
    return Array.from(new Set([v[0], q(0.25), q(0.5), q(0.75)])).concat([v[v.length - 1]]);
  }
  function renderPublic() {
    const src = S.publicSrc;
    const vals = S.grid.cells.map((c) => c[src].n).filter((n) => n != null);
    const br = quantBreaks(vals);
    const steps = Math.max(1, br.length - 1);
    const level = (n) => { let i = 0; while (i < steps - 1 && n >= br[i + 1]) i++; return i; };
    gridLayer.eachLayer((l) => {
      const c = l.feature, e = c[src];
      l.setStyle(e.suppressed
        ? { fillColor: "url(#hatch)", fillOpacity: 1, color: css("--line"), weight: 1 }
        : { fillColor: COLOR[src], fillOpacity: 0.2 + 0.6 * (level(e.n) / Math.max(1, steps - 1)), color: css("--line"), weight: 1 });
    });
    const ramp = Array.from({ length: steps }, (_, i) => `<span style="background:${COLOR[src]};opacity:${0.2 + 0.6 * (i / Math.max(1, steps - 1))}"></span>`).join("");
    const lab = br.length ? `<div class="ramp-labels"><span>${F.int(br[0])}</span><span>${F.int(br[br.length - 1])} candidates per cell</span></div>` : "";
    $("legend").innerHTML = `<div class="ramp">${ramp}</div>${lab}<div class="row">${swatch("hatch")}<span>fewer than ${F.int(S.grid.suppress_below)}, suppressed</span></div>`;
    $("cols").innerHTML = SRC.map((s) => {
      const t = S.summary && S.summary.sources[s];
      if (!t) return `<div class="col" style="--c:${COLOR[s]}"><div class="src">${F.srcLabel(s)}</div><div class="msg err">Summary not loaded.</div></div>`;
      return `<div class="col" style="--c:${COLOR[s]}"><div class="src">${F.srcLabel(s)}</div><div class="big">${F.int(t.candidates)}</div>` +
        `<div class="sub">candidates in ${F.int(t.groups_total)} groups</div><dl><dt>Footprints in box</dt><dd>${F.int(t.footprints_in_box)}</dd>` +
        `<dt>After exclusions</dt><dd>${F.int(t.after_exclusions)}</dd></dl></div>`;
    }).join("");
    if (cellSel) showCell(cellSel);
  }
  function showCell(l) {
    if (cellSel && cellSel._path) cellSel._path.classList.remove("sel");
    cellSel = l;
    if (l._path) l._path.classList.add("sel");
    const c = l.feature;
    const line = (s) => `<dt>${F.srcLabel(s)}</dt><dd>${c[s].suppressed ? `fewer than ${F.int(S.grid.suppress_below)}, suppressed` : F.int(c[s].n) + " candidates"}</dd>`;
    $("cell-info").innerHTML = `<div class="cellbox"><div class="label">Cell <span class="mono">${F.esc(c.id)}</span></div><div class="col" style="border:0;padding:0;margin-top:8px"><dl>${SRC.map(line).join("")}</dl></div></div>`;
  }
  async function startPublic() {
    $("query-on").hidden = true;
    $("query-off").hidden = false;
    $("table-wrap").hidden = true;
    $("results-title").textContent = "Study box totals";
    if (S.fallback) $("result-notes").innerHTML = '<p class="warn">Restricted data files were not found. Showing public mode instead.</p>';
    try { S.grid = await getJSON("data/public/grid.json"); } catch (e) {
      $("result-notes").insertAdjacentHTML("beforeend", `<p class="err">Grid file failed to load. <span class="mono">${F.esc(e.message)}</span></p>`);
      fit(boxBounds());
      return;
    }
    const km = S.grid.grid_size_m / 1000;
    addStatus("", `Public mode: candidate counts per ${km} km cell, one source at a time. Click a cell for counts.`);
    if (boxBounds()) fit(boxBounds());
    else { const ll = S.grid.cells.flatMap((c) => c.polygon.map(([lon, lat]) => [lat, lon])); fit(L.latLngBounds(ll)); }
    gridRend = L.svg({ padding: 0.5 });
    gridLayer = L.layerGroup().addTo(map);
    for (const c of S.grid.cells) {
      const l = L.polygon(c.polygon.map(([lon, lat]) => [lat, lon]), { renderer: gridRend, className: "cell" });
      l.feature = c;
      l.on("click", (e) => { L.DomEvent.stopPropagation(e); showCell(l); });
      gridLayer.addLayer(l);
    }
    const svg = gridRend._container;
    svg.insertAdjacentHTML("afterbegin", `<defs><pattern id="hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="7" height="7" fill="${css("--bg")}"/><line x1="0" y1="0" x2="0" y2="7" stroke="${css("--muted")}" stroke-width="1.4" stroke-opacity=".55"/></pattern></defs>`);
    const st = $("source-toggles");
    const btns = SRC.map((s) => {
      const b = toggleBtn(F.srcLabel(s), s === S.publicSrc, COLOR[s], () => {
        S.publicSrc = s;
        btns.forEach((x, i) => x.setAttribute("aria-pressed", String(SRC[i] === s)));
        renderPublic();
      });
      st.appendChild(b);
      return b;
    });
    $("tier-toggles").hidden = true;
    renderPublic();
  }

  /* ---------- boot ---------- */
  async function init() {
    try { S.summary = await getJSON("data/summary.json"); } catch (e) { addStatus("err", "Summary file failed to load. " + e.message); }
    try { S.integrity = await getJSON("data/INTEGRITY.json"); } catch (e) { addStatus("err", "Integrity file failed to load. Data checks are unknown."); }
    if (S.integrity) {
      const bad = SRC.filter((s) => !S.integrity[s] || !S.integrity[s].pass);
      for (const s of bad) {
        const i = S.integrity[s] || {};
        const failed = i.checks ? Object.keys(i.checks).filter((k) => !i.checks[k].pass).join(", ") : (i.status || "missing");
        addStatus("err", `Integrity check failed for ${F.srcLabel(s)}: ${failed}.`);
      }
      if (!bad.length) addStatus("", "Integrity checks passed for both sources.");
    }
    if (S.summary && S.summary.precision.status !== "MEASURED") addStatus("warn", "Precision not measured.");
    if (S.mode === "restricted") {
      const res = await Promise.allSettled(SRC.map((s) => getJSON(`data/restricted/candidates_${s}.geojson`)));
      res.forEach((r, i) => { if (r.status === "fulfilled") S.props[SRC[i]] = r.value.features; else S.errors[SRC[i]] = r.reason.message; });
      if (!Object.keys(S.props).length || !S.summary) { S.mode = "public"; S.fallback = true; }
    }
    setupTop();
    renderMethod();
    if (S.mode === "restricted") {
      addStatus("warn", "Restricted demo mode shows precise locations.");
      startRestricted();
    } else await startPublic();
    renderStatus();
    const box = boxBounds();
    if (box) L.rectangle(box, { className: "boxline", interactive: false }).addTo(map);
  }

  $("card-close").addEventListener("click", clearSelection);
  $("panel-toggle").addEventListener("click", () => {
    const open = $("panel").classList.toggle("open");
    $("panel-toggle").setAttribute("aria-expanded", String(open));
  });
  init();
})();
