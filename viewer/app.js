/* Farm Finder explorer: satellite globe, county and CEP search, 3D barns with threat cards. */
(function () {
  "use strict";
  const F = window.FFFormat, Q = window.FFQuery, P = Q.setupProj(window.proj4);
  const $ = (id) => document.getElementById(id);
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const LV = ["Severe", "High", "Moderate", "Low"];
  const LC = { Severe: css("--severe"), High: css("--high"), Moderate: css("--moderate"), Low: css("--low") };
  const ZONES = [3, 10]; // km: protection and surveillance zones set around a confirmed outbreak
  const M2 = " m\u00b2";
  // Risk factors, in the order of the weights in meta.json. pct is the share of mapped barns this one ranks above.
  const FACTORS = {
    n3: { name: "Barns within 3 km", val: (p) => F.int(p.n3), drv: (p) => `a crowded 3 km zone with ${plural(p.n3, "other barn", "other barns")}`,
      why: "3 km is the protection zone drawn around a confirmed case. Every barn inside it is a candidate for the next one." },
    n10: { name: "Barns within 10 km", val: (p) => F.int(p.n10), drv: (p) => `a busy 10 km area with ${F.int(p.n10)} barns`,
      why: "10 km is the surveillance zone. More farms in it means more trucks, feed deliveries and staff moving between them." },
    area3: { name: "Barn roof within 3 km", val: (p) => F.int(p.area3_m2) + M2, drv: (p) => `${F.int(p.area3_m2)}${M2} of housing within 3 km`,
      why: "Total housing nearby, a stand-in for how many animals live close by." },
    group: { name: "Sheds on the same site", val: (p) => F.int(p.group_size), drv: (p) => `${F.int(p.group_size)} sheds on one site`,
      why: "Sheds within 60 m of each other usually share staff, vehicles and feed lines, so one infected shed rarely stays alone." },
    close: { name: "Nearest barn", val: (p) => F.int(p.nearest_m) + " m", drv: (p) => `a neighbour only ${F.int(p.nearest_m)} m away`,
      why: "Short gaps let disease cross on dust, insects, rodents and people walking between sheds." },
    size: { name: "Size of this barn", val: (p) => F.int(p.area_m2) + M2, drv: (p) => `a large house of ${F.int(p.area_m2)}${M2}`,
      why: "A bigger house holds more animals. If infected it sheds more virus, and the loss is larger." },
  };
  const DISEASES = {
    hpai: { name: "Avian influenza (HPAI H5N1)", status: "Recorded in Paraná", warn: true,
      note: (p) => `Arrives with wild birds, then moves between farms on trucks, people and equipment. With ${plural(p.n3, "barn", "barns")} within 3 km, one infected flock nearby would put this house inside a protection zone.` },
    nd: { name: "Newcastle disease", status: "Recorded in southern Brazil", warn: true,
      note: (p) => `Spreads by contact, short-range aerosols and shared equipment. The nearest barn is ${F.int(p.nearest_m)} m away.` },
    csf: { name: "Classical swine fever", status: "Paraná is in the free zone", warn: false,
      note: (p) => `Paraná sits in Brazil's officially recognised free zone. The likely way in is moving live pigs or pork from the north-east.${p.group_size > 1 ? ` Once inside, ${F.int(p.group_size)} sheds on one site would share it quickly.` : ""}` },
    asf: { name: "African swine fever", status: "Absent from Brazil", warn: false,
      note: () => "The likely way in is imported pork products, feed or trucks. No record points to it near this barn." },
  };
  const HOUSING = {
    poultry: { label: "Likely poultry house", show: ["hpai", "nd"],
      text: (p) => `Long, narrow house, ${F.int(p.length_m)} by ${F.int(p.width_m)} m. Broiler and layer houses in Brazil have this shape, so poultry diseases are shown and pig diseases are left out.` },
    pig: { label: "Likely pig barn", show: ["csf", "asf"],
      text: (p) => `Shorter shed, ${F.int(p.length_m)} by ${F.int(p.width_m)} m. Pig finishing and nursery barns usually have this shape, so pig diseases are shown and poultry diseases are left out.` },
    unclear: { label: "Use unclear", show: ["hpai", "nd", "csf", "asf"],
      text: (p) => `Wide shed, ${F.int(p.width_m)} m across. It could hold pigs, poultry, dairy cows or storage, so both groups of diseases are shown.` },
  };
  const haversineKm = (a, b, c, d) => {
    const r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2), y = Math.sin(((d - b) * r) / 2);
    return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y));
  };
  const IBGE_MUN = (id) => `https://servicodados.ibge.gov.br/api/v3/malhas/municipios/${id}?formato=application/vnd.geo%2Bjson&qualidade=intermediaria`;
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
  const HOME = { center: [-51.5, -14.5], zoom: 3.2, pitch: 0, bearing: 0 };
  const params = new URLSearchParams(location.search);
  const REDUCE = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fly = (opts) => (REDUCE ? map.jumpTo(opts) : map.flyTo(opts));

  const S = { props: [], byId: {}, meta: null, counties: {}, munis: [], pr: null, states: null,
    county: null, selected: null, armed: false, outbreak: null, in3: [], in10: [] };

  async function getJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(url + ": HTTP " + r.status);
    return r.json();
  }
  const setStatus = (t, err) => { $("status").textContent = t; $("status").classList.toggle("err", !!err); };
  const norm = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const plural = (n, a, b) => `${F.int(n)} ${n === 1 ? a : b}`;
  const fc = (features) => ({ type: "FeatureCollection", features: features || [] });

  /* ---------- map ---------- */
  const map = new maplibregl.Map({
    container: "map",
    style: {
      version: 8,
      projection: { type: "globe" },
      sky: { "sky-color": "#0e1116", "horizon-color": "#1b2633", "fog-color": "#0e1116",
        "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 1, 5, 1, 8, 0] },
      light: { anchor: "viewport", color: "#ffffff", intensity: 0.3, position: [1.4, 210, 35] },
      sources: {
        imagery: { type: "raster", tileSize: 256, maxzoom: 18, tiles: [ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}"],
          attribution: "Imagery: Esri, Maxar, Earthstar Geographics" },
        labels: { type: "raster", tileSize: 256, maxzoom: 18, tiles: [ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"] },
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#0e1116" } },
        { id: "imagery", type: "raster", source: "imagery", paint: { "raster-saturation": -0.1, "raster-brightness-max": 0.9 } },
        { id: "labels", type: "raster", source: "labels", paint: { "raster-opacity": 0.85 } },
      ],
    },
    center: HOME.center, zoom: HOME.zoom, maxZoom: 17.6, maxPitch: 75,
    attributionControl: { compact: true, customAttribution:
      "Footprints: Google Open Buildings (CC BY 4.0), Microsoft Global ML Building Footprints (ODbL). Land cover: ESA WorldCover. Boundaries: IBGE." },
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
  map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
  map.once("load", () => { const a = document.querySelector(".maplibregl-ctrl-attrib"); if (a) a.classList.remove("maplibregl-compact-show"); });
  const hover = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12 });

  function levelColor(scenario) {
    const base = ["match", ["get", "level"], "Severe", LC.Severe, "High", LC.High, "Moderate", LC.Moderate, LC.Low];
    if (!scenario) return base;
    return ["case",
      ["in", ["get", "id"], ["literal", S.in3]], LC.Severe,
      ["in", ["get", "id"], ["literal", S.in10]], ["match", ["get", "level"], "Severe", LC.Severe, LC.High],
      base];
  }

  function addLayers(walls, roofs) {
    const analysedIds = Object.keys(S.counties);
    map.addSource("states", { type: "geojson", data: S.states });
    map.addSource("pr", { type: "geojson", data: S.pr });
    map.addSource("csel", { type: "geojson", data: fc() });
    map.addSource("zones", { type: "geojson", data: fc() });
    map.addSource("pts", { type: "geojson", data: fc(S.props.map((p) => ({ type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] }, properties: { id: p.id, level: p.level } }))) });
    map.addSource("walls", { type: "geojson", data: walls });
    map.addSource("roofs", { type: "geojson", data: roofs });
    map.addSource("sel", { type: "geojson", data: fc() });
    map.addLayer({ id: "states-line", type: "line", source: "states", paint: { "line-color": "#ffffff", "line-width": 1, "line-opacity": ["interpolate", ["linear"], ["zoom"], 3, 0.45, 9, 0.15] } });
    map.addLayer({ id: "pr-fill", type: "fill", source: "pr", paint: { "fill-color": "#000", "fill-opacity": 0 } });
    map.addLayer({ id: "pr-line", type: "line", source: "pr", minzoom: 5.5, paint: { "line-color": "#ffffff", "line-width": 0.6, "line-opacity": 0.3 } });
    map.addLayer({ id: "an-fill", type: "fill", source: "pr", filter: ["in", ["get", "id"], ["literal", analysedIds]],
      paint: { "fill-color": LC.Moderate, "fill-opacity": ["interpolate", ["linear"], ["zoom"], 4, 0.35, 9, 0.08, 12, 0] } });
    map.addLayer({ id: "an-line", type: "line", source: "pr", filter: ["in", ["get", "id"], ["literal", analysedIds]],
      paint: { "line-color": LC.Moderate, "line-width": 1.4, "line-opacity": 0.85 } });
    map.addLayer({ id: "csel-line", type: "line", source: "csel", paint: { "line-color": "#ffffff", "line-width": 2.5 } });
    map.addLayer({ id: "zones-fill", type: "fill", source: "zones", paint: { "fill-color": LC.Severe, "fill-opacity": ["match", ["get", "km"], 3, 0.16, 0.07] } });
    map.addLayer({ id: "zones-line", type: "line", source: "zones", paint: { "line-color": LC.Severe, "line-width": 1.6 } });
    map.addLayer({ id: "dots", type: "circle", source: "pts", paint: {
      "circle-color": levelColor(false), "circle-stroke-color": "#0e1116", "circle-stroke-width": 1,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, 2.5, 10, 4.5, 13, 7],
      "circle-opacity": ["interpolate", ["linear"], ["zoom"], 13, 1, 14.5, 0],
      "circle-stroke-opacity": ["interpolate", ["linear"], ["zoom"], 13, 1, 14.5, 0] } });
    map.addLayer({ id: "walls", type: "fill-extrusion", source: "walls", minzoom: 12.5, paint: {
      "fill-extrusion-color": "#d9d3c5", "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": 0,
      "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 12.5, 0, 13.5, 1] } });
    map.addLayer({ id: "roofs", type: "fill-extrusion", source: "roofs", minzoom: 12.5, paint: {
      "fill-extrusion-color": levelColor(false), "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": ["get", "b"],
      "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 12.5, 0, 13.5, 1] } });
    map.addLayer({ id: "sel-ring", type: "circle", source: "sel", paint: {
      "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": "#ffffff", "circle-stroke-width": 2,
      "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 10, 9, 16, 60, 19, 400], "circle-pitch-alignment": "map" } });
  }

  /* ---------- panel: start and county views ---------- */
  function levelBar(levels, total) {
    return `<div class="bar">${LV.map((l) => `<span style="width:${(100 * (levels[l] || 0)) / Math.max(1, total)}%;background:${LC[l]}"></span>`).join("")}</div>`;
  }
  function renderStart() {
    const list = Object.entries(S.counties).sort((a, b) => b[1].count - a[1].count);
    $("county-list").innerHTML = list.map(([id, c]) =>
      `<li tabindex="0" data-id="${id}"><div class="row"><span>${F.esc(c.name)}</span><span class="n">${plural(c.count, "barn", "barns")}</span></div>${levelBar(c.levels, c.count)}</li>`).join("");
    $("coverage-note").textContent = `Barns are mapped in ${list.length} counties of western Paraná. Other counties can be searched, but show no barns yet.`;
  }
  function showStart() {
    S.county = null;
    $("view-start").hidden = false;
    $("view-county").hidden = true;
    if (map.getSource("csel")) map.getSource("csel").setData(fc());
  }

  function renderCounty(id, name) {
    $("view-start").hidden = true;
    $("view-county").hidden = false;
    $("cname").textContent = name;
    const ps = S.props.filter((p) => p.county_id === id);
    if (!ps.length) {
      $("county-body").innerHTML = `<div class="empty">No barns are mapped in ${F.esc(name)} yet. Mapping currently covers ${Object.keys(S.counties).length} counties of western Paraná. Go back to the county list to explore them.</div>`;
      return;
    }
    const lv = {};
    LV.forEach((l) => (lv[l] = ps.filter((p) => p.level === l).length));
    const groups = new Set(ps.map((p) => p.group_id)).size;
    const top = ps.slice().sort((a, b) => b.score - a.score).slice(0, 8);
    $("county-body").innerHTML =
      `<div class="big" id="cbig">0</div><div class="bigsub">barn-like structures in ${plural(groups, "group", "groups")}</div>` +
      levelBar(lv, ps.length) +
      `<div class="lvlgrid">${LV.map((l) => `<div style="--c:${LC[l]}"><b>${F.int(lv[l])}</b><small>${l}</small></div>`).join("")}</div>` +
      `<div class="label">Highest risk barns</div><ul class="toplist">${top.map((p) =>
        `<li data-id="${p.id}"><span class="pill" style="--c:${LC[p.level]}">${p.level}</span><span>Barn <span class="mono">${p.id}</span><br><span class="meta">${plural(p.n3, "barn", "barns")} within 3 km</span></span><span class="mono">${F.int(p.score)}</span></li>`).join("")}</ul>`;
    F.tick($("cbig"), ps.length);
  }

  function bboxOf(geom) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    const walk = (c) => {
      if (typeof c[0] === "number") { b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]); }
      else c.forEach(walk);
    };
    walk(geom.coordinates);
    return [[b[0], b[1]], [b[2], b[3]]];
  }

  async function selectCounty(id, name) {
    id = String(id);
    S.county = id;
    renderCounty(id, name);
    closeSuggest();
    let feat = S.pr && S.pr.features.find((f) => f.properties.id === id);
    if (!feat) {
      try {
        const g = await getJSON(IBGE_MUN(id));
        feat = g.features ? g.features[0] : g;
      } catch (e) { setStatus(`Could not load the boundary for ${name}. Check the connection and try again.`, true); return; }
    }
    if (S.county !== id) return;
    map.getSource("csel").setData(fc([feat]));
    const hasBarns = !!S.counties[id];
    const cam = map.cameraForBounds(bboxOf(feat.geometry), { padding: { top: 120, bottom: 60, left: 420, right: 80 } });
    fly(Object.assign(cam, { pitch: hasBarns ? 50 : 20, bearing: hasBarns ? -12 : 0, duration: 1600, essential: true }));
  }

  /* ---------- search: counties and CEP ---------- */
  let sugIdx = -1;
  function closeSuggest() { $("suggest").hidden = true; sugIdx = -1; }
  function renderSuggest(items) {
    const ul = $("suggest");
    ul.innerHTML = items.map((it, i) => it.msg
      ? `<li class="msg">${F.esc(it.msg)}</li>`
      : `<li role="option" data-i="${i}" aria-selected="false"><span>${F.esc(it.name)} <span class="uf">${it.uf}</span></span>${S.counties[it.id] ? '<span class="tag">Barns mapped</span>' : ""}</li>`).join("");
    ul.hidden = !items.length;
    ul._items = items;
  }
  function onSearchInput() {
    const v = $("q").value.trim();
    const digits = v.replace(/\D/g, "");
    if (/^\d{5}-?\d{0,3}$/.test(v)) {
      renderSuggest([{ msg: digits.length === 8 ? `Press Enter to look up CEP ${digits.slice(0, 5)}-${digits.slice(5)}` : "Type all 8 digits of the CEP" }]);
      return;
    }
    if (v.length < 2) { closeSuggest(); return; }
    const n = norm(v.split(",")[0]);
    const starts = [], has = [];
    for (const [id, name, uf] of S.munis) {
      const k = norm(name);
      if (k.startsWith(n)) starts.push({ id: String(id), name, uf });
      else if (has.length < 10 && k.includes(n)) has.push({ id: String(id), name, uf });
    }
    const items = starts.concat(has).slice(0, 40);
    items.sort((a, b) => (S.counties[b.id] ? 1 : 0) - (S.counties[a.id] ? 1 : 0));
    renderSuggest(items.length ? items.slice(0, 10) : [{ msg: "No county matches that name." }]);
  }
  async function lookupCEP(digits) {
    renderSuggest([{ msg: "Looking up CEP..." }]);
    try {
      const r = await getJSON(`https://viacep.com.br/ws/${digits}/json/`);
      if (r.erro || !r.ibge) { renderSuggest([{ msg: "CEP not found. Check the number and try again." }]); return; }
      const m = S.munis.find((x) => String(x[0]) === r.ibge);
      $("q").value = `${digits.slice(0, 5)}-${digits.slice(5)}, ${r.localidade} ${r.uf}`;
      selectCounty(r.ibge, m ? `${m[1]}, ${m[2]}` : `${r.localidade}, ${r.uf}`);
    } catch (e) { renderSuggest([{ msg: "CEP lookup failed. Check the connection and try again." }]); }
  }
  function pickSuggest(i) {
    const it = ($("suggest")._items || [])[i];
    if (!it || it.msg) return;
    $("q").value = `${it.name}, ${it.uf}`;
    selectCounty(it.id, `${it.name}, ${it.uf}`);
  }

  /* ---------- structure card ---------- */
  function meter(score) {
    const cuts = S.meta.level_cuts;
    const order = ["Low", "Moderate", "High", "Severe"];
    const segs = order.map((l, i) => `<span style="width:${(i < 3 ? cuts[order[i + 1]] : 100) - cuts[l]}%;--c:${LC[l]}"></span>`).join("");
    return `<div class="meter">${segs}<i style="left:calc(${Math.min(99.5, score)}% - 1px)"></i></div>`;
  }
  function scenarioLine(p) {
    if (!S.outbreak) return "";
    if (S.outbreak.src === p.id) return `<div class="scen in3"><b>This barn is the simulated case.</b>${impactText(S.impact)}</div>`;
    const d = Math.hypot(p.x_m - S.outbreak.x, p.y_m - S.outbreak.y);
    if (d <= ZONES[0] * 1000) return `<div class="scen in3">Scenario: ${F.km(d)} km from the simulated case, inside the ${ZONES[0]} km protection zone. Movement would stop and the farm would be inspected first.</div>`;
    if (d <= ZONES[1] * 1000) return `<div class="scen">Scenario: ${F.km(d)} km from the simulated case, inside the ${ZONES[1]} km surveillance zone. The farm would be tested and need permits to move animals.</div>`;
    return `<div class="scen" style="background:#1c232d;color:var(--muted)">Scenario: ${F.km(d)} km from the simulated case, outside both zones.</div>`;
  }
  function whyHtml(p) {
    const w = S.meta.weights || {};
    const rows = Object.keys(FACTORS).filter((k) => w[k] != null).map((k) => ({ k, pct: p.pct[k], max: w[k] * 100, pts: w[k] * p.pct[k] * 100 }))
      .sort((a, b) => b.pts - a.pts);
    const top = rows.filter((r) => r.pct >= 0.6).slice(0, 2).map((r) => FACTORS[r.k].drv(p));
    const low = rows.filter((r) => r.pct < 0.35).sort((a, b) => a.pct - b.pct)[0];
    const rank = Math.round(p.score_pct * 100);
    let lead = `Ranks above ${rank}% of mapped barns. `;
    lead += top.length ? `Driven mainly by ${top.join(" and ")}.` : `No single factor stands out; it sits near the middle on most of them.`;
    if (low) lead += ` Held down by ${FACTORS[low.k].name.toLowerCase()} (${FACTORS[low.k].val(p)}), which is lower than for most barns.`;
    const rank1 = (v) => (v >= 0.5 ? `top ${Math.max(1, Math.round((1 - v) * 100))}%` : `bottom ${Math.max(1, Math.round(v * 100))}%`);
    return `<p class="lead2">${F.esc(lead)}</p><div class="fx">${rows.map((r) =>
      `<div class="f"><div class="fh"><span>${FACTORS[r.k].name}</span><b>${FACTORS[r.k].val(p)}</b></div>` +
      `<div class="fbar"><span style="width:${(100 * r.pts) / 25}%;max-width:100%"></span><i style="left:${(100 * r.max) / 25}%"></i></div>` +
      `<div class="fm"><span>${rank1(r.pct)} of barns</span><span>${F.int(r.pts)} of ${F.int(r.max)} points</span></div>` +
      `<p>${FACTORS[r.k].why}</p></div>`).join("")}</div>`;
  }
  function diseaseHtml(p) {
    const h = HOUSING[p.housing] || HOUSING.unclear;
    const recs = S.meta.outbreaks || [];
    return `<div class="house"><b>${h.label}</b><p>${h.text(p)}</p></div><div class="dz">${h.show.map((k) => {
      const d = DISEASES[k];
      const rs = recs.filter((o) => o.disease === k).map((o) => ({ o, km: haversineKm(p.lat, p.lon, o.lat, o.lon) })).sort((a, b) => a.km - b.km);
      return `<div><div class="dzh"><b>${d.name}</b><span class="chip${d.warn ? " warn" : ""}">${d.status}</span></div>` +
        `<p>${d.note(p)}</p>${rs.map(({ o, km }) => `<p class="rec"><span class="mono">${F.int(Math.round(km / 10) * 10)} km</span> ${F.esc(o.place)}, ${F.esc(o.date)}. ${F.esc(o.what)}. <a href="${F.esc(o.source)}" target="_blank" rel="noopener">Source</a></p>`).join("")}</div>`;
    }).join("")}</div>`;
  }
  function openCard(id, fly) {
    const p = S.byId[id];
    if (!p) return;
    S.selected = id;
    map.getSource("sel").setData(fc([{ type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] }, properties: {} }]));
    const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
    $("card-body").innerHTML =
      `<div class="hd" style="--c:${LC[p.level]}"><div class="kind">Barn-like structure${p.county ? ", " + F.esc(p.county) : ""}</div>` +
      `<div class="ttl">Barn <span class="mono">${p.id}</span></div>` +
      `<div class="label">Disease spread threat</div><div class="threat" style="--c:${LC[p.level]}"><span class="lvl">${p.level}</span><span class="sc">score ${F.int(p.score)} of 100</span></div>${meter(p.score)}${scenarioLine(p)}</div>` +
      `<div class="bd"><h3>Why this level</h3>${whyHtml(p)}` +
      `<h3>Diseases to watch</h3>${diseaseHtml(p)}` +
      `<h3>Neighbourhood</h3><dl>${row("Barns within 1 km", F.int(p.n1))}${row("Barns within 3 km", F.int(p.n3))}${row("Barns within 10 km", F.int(p.n10))}${row("Barn roof within 3 km", F.int(p.area3_m2) + M2)}${row("Nearest barn", F.int(p.nearest_m) + " m")}</dl>` +
      `<h3>Structure</h3><dl>${row("Length", F.one(p.length_m) + " m")}${row("Width", F.one(p.width_m) + " m")}${row("Roof area", F.int(p.area_m2) + M2)}${row("Orientation", F.deg(p.orientation_deg))}${row("Layout", `${p.pattern}, ${plural(p.group_size, "shed", "sheds")}`)}${row("Location", `<span class="mono">${F.coord(p.lat)}, ${F.coord(p.lon)}</span>`)}</dl>` +
      `<div class="simbtns"><button class="btn" id="card-fly">Fly to barn</button><button class="btn" id="card-drill">Simulate outbreak here</button></div>` +
      `</div>`;
    $("card").hidden = false;
    $("card").scrollTop = 0;
    $("card-fly").onclick = () => flyToBarn(p);
    $("card-drill").onclick = () => placeOutbreak(p.lon, p.lat, p.id);
    if (fly) flyToBarn(p);
  }
  function flyToBarn(p) {
    fly({ center: [p.lon, p.lat], zoom: 16.6, pitch: 50, bearing: map.getBearing() || -20, duration: 1500, essential: true,
    });
  }
  function closeCard() {
    S.selected = null;
    $("card").hidden = true;
    if (map.getSource("sel")) map.getSource("sel").setData(fc());
  }

  /* ---------- outbreak scenario ---------- */
  function ringCoords(x, y, r) {
    const out = [];
    for (let i = 0; i <= 96; i++) {
      const a = (i / 96) * 2 * Math.PI;
      out.push(P.toLonLat(x + r * Math.cos(a), y + r * Math.sin(a)));
    }
    return out;
  }
  let zoneRaf = 0;
  function drawZones(x, y) {
    cancelAnimationFrame(zoneRaf);
    const t0 = performance.now(), ms = 380;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const step = (t) => {
      const k = reduce ? 1 : Math.max(0, Math.min(1, (t - t0) / ms));
      const e = 1 - Math.pow(1 - k, 3);
      map.getSource("zones").setData(fc(ZONES.slice().reverse().map((km) => ({ type: "Feature", properties: { km },
        geometry: { type: "Polygon", coordinates: [ringCoords(x, y, Math.max(1, km * 1000 * e))] } }))));
      if (k < 1) zoneRaf = requestAnimationFrame(step);
    };
    zoneRaf = requestAnimationFrame(step);
  }
  const SIM_HINT = "If a farm is confirmed infected, Brazil's response draws a 3 km protection zone and a 10 km surveillance zone around it. Pick a site on the map to see which mapped barns would be caught, how much housing that is, and which farms to visit first.";
  // Overall effect of a simulated case: barns, farm sites, housing and counties inside each zone.
  function impactOf(ds, src) {
    const z3 = ds.filter((o) => o.d <= ZONES[0] * 1000).map((o) => o.p), z10 = ds.filter((o) => o.d > ZONES[0] * 1000 && o.d <= ZONES[1] * 1000).map((o) => o.p);
    const sites = (ps) => new Set(ps.map((p) => p.group_id)).size;
    const counties = [...new Set(z3.concat(z10).map((p) => p.county).filter(Boolean))].map((c) => c.split(",")[0]);
    return { n3: z3.length, n10: z10.length, s3: sites(z3), s10: sites(z10),
      a3: z3.reduce((t, p) => t + p.area_m2, 0), a10: z10.reduce((t, p) => t + p.area_m2, 0),
      severe: z3.concat(z10).filter((p) => p.level === "Severe" || p.level === "High").length,
      sameSite: src ? z3.filter((p) => p.group_id === src.group_id).length : 0, counties };
  }
  function impactText(m) {
    const t = [];
    if (m.sameSite) t.push(`${plural(m.sameSite, "other shed", "other sheds")} on the same site would be handled as part of the infected farm.`);
    t.push(`${plural(m.n3, "barn", "barns")} on ${plural(m.s3, "farm site", "farm sites")} fall in the ${ZONES[0]} km protection zone, with ${F.int(m.a3)}${M2} of housing. Animal movement there would stop and each farm would be inspected.`);
    t.push(`${plural(m.n10, "more barn", "more barns")} on ${plural(m.s10, "site", "sites")} fall in the ${ZONES[1]} km surveillance zone, with ${F.int(m.a10)}${M2} of housing. They would be tested and need permits to move animals.`);
    if (m.n3 + m.n10) t.push(`${F.int(m.severe)} of the affected barns are already rated High or Severe.${m.counties.length ? ` The zones reach into ${m.counties.join(", ")}.` : ""}`);
    else t.push(`No other mapped barns are within ${ZONES[1]} km, so the zones would stop no other farms.`);
    return t.map((x) => `<span class="ln">${F.esc(x)}</span>`).join("");
  }
  function placeOutbreak(lon, lat, srcId) {
    setArmed(false);
    const src = srcId ? S.byId[srcId] : null;
    const [x, y] = src ? [src.x_m, src.y_m] : P.toXY(lon, lat);
    S.outbreak = { lon, lat, x, y, src: srcId || null };
    const ds = S.props.filter((p) => p.id !== srcId).map((p) => ({ p, d: Math.hypot(p.x_m - x, p.y_m - y) })).sort((a, b) => a.d - b.d);
    S.impact = impactOf(ds, src);
    S.in3 = ds.filter((o) => o.d <= ZONES[0] * 1000).map((o) => o.p.id).concat(srcId ? [srcId] : []);
    S.in10 = ds.filter((o) => o.d > ZONES[0] * 1000 && o.d <= ZONES[1] * 1000).map((o) => o.p.id);
    drawZones(x, y);
    map.setPaintProperty("roofs", "fill-extrusion-color", levelColor(true));
    map.setPaintProperty("dots", "circle-color", levelColor(true));
    const near = ds.filter((o) => o.d <= ZONES[1] * 1000).slice(0, 6);
    $("sim-out").innerHTML =
      (src ? `<p class="simsrc">Simulated case: Barn <span class="mono">${src.id}</span>${src.county ? ", " + F.esc(src.county) : ""}</p>` : "") +
      `<div class="zones"><div style="--c:${LC.Severe}"><b id="z3">0</b><small>${src ? "other " : ""}barns in the ${ZONES[0]} km protection zone</small></div>` +
      `<div style="--c:${LC.High}"><b id="z10">0</b><small>more in the ${ZONES[1]} km surveillance zone</small></div></div>` +
      `<p class="impact">${impactText(S.impact)}</p>` +
      (near.length
        ? `<div class="label" style="margin-top:16px">Closest barns</div><ul class="toplist">${near.map((o) => {
            const z1 = o.d <= ZONES[0] * 1000;
            return `<li data-id="${o.p.id}"><span class="pill" style="--c:${z1 ? LC.Severe : LC.High}">${z1 ? ZONES[0] : ZONES[1]} km</span><span>Barn <span class="mono">${o.p.id}</span></span><span class="mono">${F.km(o.d)} km</span></li>`;
          }).join("")}</ul>`
        : `<p class="hint">No mapped barns within ${ZONES[1]} km. Barns are mapped only in the ${Object.keys(S.counties).length} analysed counties.</p>`);
    F.tick($("z3"), S.impact.n3);
    F.tick($("z10"), S.in10.length);
    $("sim-clear").hidden = false;
    $("sim-hint").textContent = "Barns inside the zones are recoloured on the map: red inside 3 km, orange inside 10 km. Open any barn to see how the scenario affects it.";
    if (S.selected) openCard(S.selected, false);
  }
  function clearOutbreak() {
    S.outbreak = null; S.impact = null; S.in3 = []; S.in10 = [];
    map.getSource("zones").setData(fc());
    map.setPaintProperty("roofs", "fill-extrusion-color", levelColor(false));
    map.setPaintProperty("dots", "circle-color", levelColor(false));
    $("sim-out").innerHTML = "";
    $("sim-clear").hidden = true;
    $("sim-hint").textContent = SIM_HINT;
    if (S.selected) openCard(S.selected, false);
  }
  function setArmed(v) {
    S.armed = v;
    $("sim").classList.toggle("on", v);
    $("sim").textContent = v ? "Click the map to pick the site" : "Pick outbreak site";
    map.getCanvas().style.cursor = v ? "crosshair" : "";
  }

  /* ---------- events ---------- */
  const CLICKABLE = ["roofs", "walls", "dots"];
  function wireMap() {
    map.on("click", (e) => {
      if (S.armed) { placeOutbreak(e.lngLat.lng, e.lngLat.lat); return; }
      const hit = map.queryRenderedFeatures(e.point, { layers: CLICKABLE });
      if (hit.length) { openCard(hit[0].properties.id, false); return; }
      const c = map.queryRenderedFeatures(e.point, { layers: ["pr-fill"] })[0];
      if (c && c.properties.id !== S.county && map.getZoom() < 12) selectCounty(c.properties.id, `${c.properties.name}, ${c.properties.uf}`);
    });
    for (const l of CLICKABLE) {
      map.on("mousemove", l, (e) => {
        if (S.armed) return;
        map.getCanvas().style.cursor = "pointer";
        const p = S.byId[e.features[0].properties.id];
        if (p) hover.setLngLat(e.lngLat).setHTML(`Barn <span class="mono">${p.id}</span>, <b style="color:${LC[p.level]}">${p.level}</b>`).addTo(map);
      });
      map.on("mouseleave", l, () => { if (!S.armed) map.getCanvas().style.cursor = ""; hover.remove(); });
    }
  }
  function wireUI() {
    $("q").addEventListener("input", onSearchInput);
    $("q").addEventListener("focus", onSearchInput);
    $("q").addEventListener("keydown", (e) => {
      const lis = [...$("suggest").querySelectorAll("li[role=option]")];
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!lis.length) return;
        sugIdx = (sugIdx + (e.key === "ArrowDown" ? 1 : lis.length - 1)) % lis.length;
        lis.forEach((li, i) => li.setAttribute("aria-selected", String(i === sugIdx)));
      } else if (e.key === "Enter") {
        const v = $("q").value.trim();
        if (/^\d{5}-?\d{3}$/.test(v)) lookupCEP(v.replace(/\D/g, ""));
        else pickSuggest(sugIdx >= 0 ? Number(lis[sugIdx].dataset.i) : 0);
      } else if (e.key === "Escape") closeSuggest();
    });
    $("suggest").addEventListener("mousedown", (e) => { const li = e.target.closest("li[role=option]"); if (li) { e.preventDefault(); pickSuggest(Number(li.dataset.i)); } });
    document.addEventListener("click", (e) => { if (!e.target.closest(".search")) closeSuggest(); });
    const openCounty = (li) => selectCounty(li.dataset.id, S.counties[li.dataset.id].name);
    $("county-list").addEventListener("click", (e) => { const li = e.target.closest("li"); if (li) openCounty(li); });
    $("county-list").addEventListener("keydown", (e) => { if (e.key === "Enter") { const li = e.target.closest("li"); if (li) openCounty(li); } });
    $("panel").addEventListener("click", (e) => { const li = e.target.closest(".toplist li"); if (li) openCard(li.dataset.id, true); });
    $("back").addEventListener("click", () => { showStart(); fly(Object.assign({ duration: 1600 }, HOME)); });
    $("sim").addEventListener("click", () => setArmed(!S.armed));
    $("sim-clear").addEventListener("click", clearOutbreak);
    $("card-close").addEventListener("click", closeCard);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (S.armed) setArmed(false); else closeCard(); } });
    $("panel-toggle").addEventListener("click", () => $("panel-toggle").setAttribute("aria-expanded", String($("panel").classList.toggle("open"))));
  }

  function renderLegend() {
    const cuts = S.meta.level_cuts;
    $("legend").innerHTML = LV.map((l) => `<div class="row"><span class="sw" style="--c:${LC[l]}"></span>${l}<span class="d">${l === "Low" ? "score under " + cuts.Moderate : "score " + cuts[l] + " and up"}</span></div>`).join("");
  }

  /* ---------- boot ---------- */
  async function init() {
    wireUI();
    $("sim-hint").textContent = SIM_HINT;
    const files = ["structures.geojson", "walls.geojson", "roofs.geojson", "meta.json", "counties_analysed.json", "municipios.json", "br_states.geojson", "pr_counties.geojson"];
    const res = await Promise.allSettled(files.map((f) => getJSON("data/app/" + f)));
    const failed = files.filter((f, i) => res[i].status !== "fulfilled");
    const [pts, walls, roofs, meta, counties, munis, states, pr] = res.map((r) => (r.status === "fulfilled" ? r.value : null));
    if (failed.length) setStatus(`Some map data failed to load: ${failed.join(", ")}. Parts of the map are unavailable.`, true);
    S.meta = meta || { level_cuts: { Severe: 75, High: 55, Moderate: 35, Low: 0 } };
    S.counties = counties || {};
    S.munis = munis || [];
    S.states = states || fc();
    S.pr = pr || fc();
    S.props = pts ? pts.features.map((f) => f.properties) : [];
    S.props.forEach((p) => (S.byId[p.id] = p));
    renderStart();
    renderLegend();
    const ready = () => {
      addLayers(walls || fc(), roofs || fc());
      wireMap();
      const c = params.get("county"), b = params.get("barn"), d = params.get("drill");
      if (c && S.counties[c]) selectCounty(c, S.counties[c].name);
      if (b && S.byId[b]) openCard(b, true);
      if (d && S.byId[d]) placeOutbreak(S.byId[d].lon, S.byId[d].lat, d);
      else if (d) { const [lo, la] = d.split(",").map(Number); if (isFinite(lo) && isFinite(la)) placeOutbreak(lo, la); }
    };
    if (map.loaded()) ready(); else map.once("load", ready);
  }
  init();
})();
