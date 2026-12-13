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
      alt: () => "Spreads through moving live pigs, pork products and contact between nearby herds.",
      note: (p) => `Paraná sits in Brazil's officially recognised free zone. The likely way in is moving live pigs or pork from the north-east.${p.group_size > 1 ? ` Once inside, ${F.int(p.group_size)} sheds on one site would share it quickly.` : ""}` },
    asf: { name: "African swine fever", status: "Absent from Brazil", warn: false,
      alt: () => "Spreads through pigs, pork products, feed and trucks, and survives a long time in meat and on equipment.",
      note: () => "The likely way in is imported pork products, feed or trucks. No record points to it near this barn." },
  };
  const HOUSING = {
    poultry: { label: "Likely poultry house", show: ["hpai", "nd"],
      text: (p) => `Long, narrow house, ${F.int(p.length_m)} by ${F.int(p.width_m)} m. Broiler and layer houses usually have this shape, so poultry diseases are shown and pig diseases are left out.` },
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
    county: null, selected: null, armed: false, outbreak: null, in3: [], in10: [],
    country: { iso: "BRA", name: "Brazil" }, countries: [], adm: null, packs: [], foreign: null, base: null };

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
    map.addSource("adm", { type: "geojson", data: fc() });
    map.addSource("packb", { type: "geojson", data: fc() });
    map.addLayer({ id: "adm-fill", type: "fill", source: "adm", paint: { "fill-color": "#000", "fill-opacity": 0 } });
    map.addLayer({ id: "adm-line", type: "line", source: "adm", paint: { "line-color": "#ffffff", "line-width": 0.6, "line-opacity": ["interpolate", ["linear"], ["zoom"], 3, 0.25, 8, 0.35] } });
    map.addLayer({ id: "states-line", type: "line", source: "states", paint: { "line-color": "#ffffff", "line-width": 1, "line-opacity": ["interpolate", ["linear"], ["zoom"], 3, 0.45, 9, 0.15] } });
    map.addLayer({ id: "pr-fill", type: "fill", source: "pr", paint: { "fill-color": "#000", "fill-opacity": 0 } });
    map.addLayer({ id: "pr-line", type: "line", source: "pr", minzoom: 5.5, paint: { "line-color": "#ffffff", "line-width": 0.6, "line-opacity": 0.3 } });
    map.addLayer({ id: "an-fill", type: "fill", source: "pr", filter: ["in", ["get", "id"], ["literal", analysedIds]],
      paint: { "fill-color": LC.Moderate, "fill-opacity": ["interpolate", ["linear"], ["zoom"], 4, 0.35, 9, 0.08, 12, 0] } });
    map.addLayer({ id: "an-line", type: "line", source: "pr", filter: ["in", ["get", "id"], ["literal", analysedIds]],
      paint: { "line-color": LC.Moderate, "line-width": 1.4, "line-opacity": 0.85 } });
    map.addLayer({ id: "packb-fill", type: "fill", source: "packb", paint: { "fill-color": LC.Moderate, "fill-opacity": ["interpolate", ["linear"], ["zoom"], 4, 0.35, 9, 0.08, 12, 0] } });
    map.addLayer({ id: "packb-line", type: "line", source: "packb", paint: { "line-color": LC.Moderate, "line-width": 1.4, "line-opacity": 0.85 } });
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
    const br = isBR();
    if (!br) return renderWorld();
    const list = Object.entries(S.counties).filter(([, c]) => (br ? !c.iso3 : c.iso3 === S.country.iso)).sort((a, b) => b[1].count - a[1].count);
    $("start-lead").textContent = br ? BR_LEAD : `Search a county in ${S.country.name}, or click one on the map.`;
    $("county-list").innerHTML = list.map(([id, c]) =>
      `<li tabindex="0" data-id="${id}"><div class="row"><span>${F.esc(c.name)}</span><span class="n">${plural(c.count, "barn", "barns")}</span></div>${levelBar(c.levels, c.count)}</li>`).join("");
    $("coverage-note").textContent = br ? `Barns are mapped in ${list.length} counties. Other counties can be searched, but show no barns yet.`
      : list.length ? `Barns are mapped in ${plural(list.length, "imported county", "imported counties")} of ${S.country.name}. Open any other county to import it.`
        : S.adm === "error" ? `County boundaries for ${S.country.name} could not be loaded. Check the connection and pick the country again.`
          : `No barns are mapped in ${S.country.name} yet. Open a county and choose Import data to download its barns.`;
  }
  function showStart() {
    S.county = null;
    closeCard();
    $("view-start").hidden = !isBR();
    $("view-world").hidden = isBR();
    $("view-county").hidden = true;
    if (map.getSource("csel")) map.getSource("csel").setData(fc());
  }

  function renderCounty(id, name) {
    closeCard();
    $("view-start").hidden = true;
    $("view-world").hidden = true;
    $("view-county").hidden = false;
    $("cname").textContent = name;
    const ps = S.props.filter((p) => p.county_id === id);
    if (!ps.length) {
      const imported = S.counties[id];
      $("county-body").innerHTML = imported && !isBR()
        ? `<div class="empty">Imported: no barn-like structures were found in ${F.esc(name)}. Its buildings were checked with the same shape, density and land-cover rules as every mapped county. Built-up or forested counties often have none.` +
          `<div class="simbtns"><button class="btn" data-act="import">Import again</button></div></div>`
        : isBR()
        ? `<div class="empty">No barns are mapped in ${F.esc(name)} yet. Barns are mapped in ${Object.keys(S.counties).filter((k) => !S.counties[k].iso3).length} counties here. Go back to the county list to explore them.</div>`
        : `<div class="empty">No barns are mapped in ${F.esc(name)} yet. Import this county to download its building outlines and find its barns. It takes a few minutes and needs a free Earth Engine key.` +
          `<div class="simbtns"><button class="btn primary" data-act="import">Import data</button><button class="btn" data-help="key">How to get an API key</button></div></div>`;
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
        `<li data-id="${p.id}"><span class="pill" style="--c:${LC[p.level]}">${p.level}</span><span>Barn <span class="mono">${p.label || p.id}</span><br><span class="meta">${plural(p.n3, "barn", "barns")} within 3 km</span></span><span class="mono">${F.int(p.score)}</span></li>`).join("")}</ul>`;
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
    if (!isBR()) return foreignSuggest(v);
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
    if (it.f) { $("q").value = it.name; selectForeign(it.f); return; }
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
    const d = distM(p);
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
    const rank = Math.min(99, Math.round(p.score_pct * 100));
    let lead = `Ranks above ${rank}% of ${p.country ? "barns mapped in this county" : "mapped barns"}. `;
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
    const recs = p.country ? [] : S.meta.outbreaks || [];
    return `<div class="house"><b>${h.label}</b><p>${h.text(p)}</p></div><div class="dz">${h.show.map((k) => {
      const d = DISEASES[k];
      const rs = recs.filter((o) => o.disease === k).map((o) => ({ o, km: haversineKm(p.lat, p.lon, o.lat, o.lon) })).sort((a, b) => a.km - b.km);
      return `<div><div class="dzh"><b>${d.name}</b>${p.country ? "" : `<span class="chip${d.warn ? " warn" : ""}">${d.status}</span>`}</div>` +
        `<p>${p.country && d.alt ? d.alt(p) : d.note(p)}</p>${p.country ? `<p class="rec">No outbreak records are loaded for ${F.esc(p.county.split(", ").pop())}.</p>` : ""}${rs.map(({ o, km }) => `<p class="rec"><span class="mono">${F.int(Math.round(km / 10) * 10)} km</span> ${F.esc(o.place)}, ${F.esc(o.date)}. ${F.esc(o.what)}. <a href="${F.esc(o.source)}" target="_blank" rel="noopener">Source</a></p>`).join("")}</div>`;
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
      `<div class="ttl">Barn <span class="mono">${p.label || p.id}</span></div>` +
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
  function distM(p) {
    const o = S.outbreak;
    return p.crs || o.geo ? haversineKm(p.lat, p.lon, o.lat, o.lon) * 1000 : Math.hypot(p.x_m - o.x, p.y_m - o.y);
  }
  function geoRing(lon, lat, r) {
    const out = [], R = 6371008.8, d = r / R, la = (lat * Math.PI) / 180, lo = (lon * Math.PI) / 180;
    for (let i = 0; i <= 96; i++) {
      const b = (i / 96) * 2 * Math.PI;
      const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
      const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
      out.push([(lo2 * 180) / Math.PI, (la2 * 180) / Math.PI]);
    }
    return out;
  }
  function ringCoords(x, y, r) {
    if (S.outbreak && S.outbreak.geo) return geoRing(S.outbreak.lon, S.outbreak.lat, r);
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
  const SIM_HINT = "When a farm is confirmed infected, animal health services usually draw a 3 km protection zone and a 10 km surveillance zone around it. Pick a site on the map to see which mapped barns would be caught, how much housing that is, and which farms to visit first.";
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
    const geo = src ? !!src.crs : !isBR();
    const [x, y] = src && !geo ? [src.x_m, src.y_m] : P.toXY(lon, lat);
    S.outbreak = { lon: src ? src.lon : lon, lat: src ? src.lat : lat, x, y, src: srcId || null, geo };
    const ds = S.props.filter((p) => p.id !== srcId).map((p) => ({ p, d: distM(p) })).sort((a, b) => a.d - b.d);
    S.impact = impactOf(ds, src);
    S.in3 = ds.filter((o) => o.d <= ZONES[0] * 1000).map((o) => o.p.id).concat(srcId ? [srcId] : []);
    S.in10 = ds.filter((o) => o.d > ZONES[0] * 1000 && o.d <= ZONES[1] * 1000).map((o) => o.p.id);
    drawZones(x, y);
    map.setPaintProperty("roofs", "fill-extrusion-color", levelColor(true));
    map.setPaintProperty("dots", "circle-color", levelColor(true));
    const near = ds.filter((o) => o.d <= ZONES[1] * 1000).slice(0, 6);
    $("sim-out").innerHTML =
      (src ? `<p class="simsrc">Simulated case: Barn <span class="mono">${src.label || src.id}</span>${src.county ? ", " + F.esc(src.county) : ""}</p>` : "") +
      `<div class="zones"><div style="--c:${LC.Severe}"><b id="z3">0</b><small>${src ? "other " : ""}barns in the ${ZONES[0]} km protection zone</small></div>` +
      `<div style="--c:${LC.High}"><b id="z10">0</b><small>more in the ${ZONES[1]} km surveillance zone</small></div></div>` +
      `<p class="impact">${impactText(S.impact)}</p>` +
      (near.length
        ? `<div class="label" style="margin-top:16px">Closest barns</div><ul class="toplist">${near.map((o) => {
            const z1 = o.d <= ZONES[0] * 1000;
            return `<li data-id="${o.p.id}"><span class="pill" style="--c:${z1 ? LC.Severe : LC.High}">${z1 ? ZONES[0] : ZONES[1]} km</span><span>Barn <span class="mono">${o.p.label || o.p.id}</span></span><span class="mono">${F.km(o.d)} km</span></li>`;
          }).join("")}</ul>`
        : `<p class="hint">No mapped barns within ${ZONES[1]} km. Barns are mapped only in the ${Object.keys(S.counties).length} analysed counties.</p>`);
    F.tick($("z3"), S.impact.n3);
    F.tick($("z10"), S.in10.length);
    $("sim-clear").hidden = false;
    $("sim-hint").textContent = "Barns inside the zones are recoloured on the map: red inside 3 km, orange inside 10 km. Open any barn to see how the scenario affects it.";
    if (!srcId) closeCard();
    else if (S.selected) openCard(S.selected, false);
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
      closeCard();
      if (!isBR()) {
        const a = map.queryRenderedFeatures(e.point, { layers: ["adm-fill"] })[0];
        const f = a && S.adm && S.adm.features && S.adm.features.find((x) => x.properties.id === String(a.properties.id));
        if (f && packKey(S.country.iso, f.properties.id) !== S.county && map.getZoom() < 12) selectForeign(f);
        return;
      }
      const c = map.queryRenderedFeatures(e.point, { layers: ["pr-fill"] })[0];
      if (c && c.properties.id !== S.county && map.getZoom() < 12) selectCounty(c.properties.id, `${c.properties.name}, ${c.properties.uf}`);
    });
    for (const l of CLICKABLE) {
      map.on("mousemove", l, (e) => {
        if (S.armed) return;
        map.getCanvas().style.cursor = "pointer";
        const p = S.byId[e.features[0].properties.id];
        if (p) hover.setLngLat(e.lngLat).setHTML(`Barn <span class="mono">${p.label || p.id}</span>, <b style="color:${LC[p.level]}">${p.level}</b>`).addTo(map);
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
        if (isBR() && /^\d{5}-?\d{3}$/.test(v)) lookupCEP(v.replace(/\D/g, ""));
        else if (lis.length) pickSuggest(Number(lis[sugIdx >= 0 ? sugIdx : 0].dataset.i));
      } else if (e.key === "Escape") closeSuggest();
    });
    $("suggest").addEventListener("mousedown", (e) => { const li = e.target.closest("li[role=option]"); if (li) { e.preventDefault(); pickSuggest(Number(li.dataset.i)); } });
    document.addEventListener("click", (e) => { if (!e.target.closest(".search")) closeSuggest(); });
    const openCounty = (li) => {
      const c = S.counties[li.dataset.id];
      if (!c.iso3) return selectCounty(li.dataset.id, c.name);
      const f = S.adm && S.adm.features && S.adm.features.find((x) => packKey(c.iso3, x.properties.id) === li.dataset.id);
      selectForeign(f || c.boundary);
    };
    $("county-list").addEventListener("click", (e) => { const li = e.target.closest("li"); if (li) openCounty(li); });
    $("county-list").addEventListener("keydown", (e) => { if (e.key === "Enter") { const li = e.target.closest("li"); if (li) openCounty(li); } });
    $("panel").addEventListener("click", (e) => { const li = e.target.closest(".toplist li"); if (li) openCard(li.dataset.id, true); });
    $("back").addEventListener("click", () => { showStart(); if (isBR()) fly(Object.assign({ duration: 1600 }, HOME)); else flyToCountry(); });
    wireWorld();
    $("sim").addEventListener("click", () => { if (!S.armed) closeCard(); setArmed(!S.armed); });
    $("sim-clear").addEventListener("click", clearOutbreak);
    $("card-close").addEventListener("click", closeCard);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (!$("help").hidden) closeDialog("help"); else if (!$("imp").hidden) closeDialog("imp");
      else if (!$("cpop").hidden) closeCountries(); else if (S.armed) setArmed(false); else closeCard();
    });
    $("panel-toggle").addEventListener("click", () => $("panel-toggle").setAttribute("aria-expanded", String($("panel").classList.toggle("open"))));
  }

  /* ---------- world: countries, their counties, imported region packs ---------- */
  const BR_LEAD = "Search any county or CEP, or open one of the counties with mapped barns.";
  const BR_PLACEHOLDER = "Search a county or CEP (e.g. Toledo, 85900-000)";
  const GB = (iso, lvl) => `https://www.geoboundaries.org/api/current/gbOpen/${iso}/${lvl}/`;
  const packKey = (iso, id) => `${iso}-${id}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  function isBR() { return !S.country || S.country.iso === "BRA"; }
  const ptFeature = (p) => ({ type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] }, properties: { id: p.id, level: p.level } });

  function renderCountries() {
    const v = norm($("cq").value.trim());
    const mapped = new Set(["BRA", ...S.packs.map((p) => p.iso3)]);
    const items = (S.countries || []).filter(([iso, name]) => !v || norm(name).includes(v) || iso.toLowerCase() === v)
      .sort((a, b) => (mapped.has(b[0]) - mapped.has(a[0])) || a[1].localeCompare(b[1]));
    $("clist2").innerHTML = items.length
      ? items.map(([iso, name]) => `<li role="option" tabindex="-1" data-iso="${iso}" data-name="${F.esc(name)}" aria-selected="${iso === S.country.iso}"><span>${F.esc(name)}</span>${mapped.has(iso) ? '<span class="tag">Barns mapped</span>' : ""}</li>`).join("")
      : `<li class="msg">No country matches that name.</li>`;
  }
  function openCountries() {
    $("cpop").hidden = false;
    $("country-btn").setAttribute("aria-expanded", "true");
    $("cq").value = "";
    renderCountries();
    $("cq").focus();
  }
  function closeCountries() { $("cpop").hidden = true; $("country-btn").setAttribute("aria-expanded", "false"); }

  async function loadAdm(iso, best) {
    let last;
    const order = ["ADM2", "ADM1", "ADM0"];
    for (const lvl of order.slice(Math.max(0, order.indexOf(best)))) {
      try {
        const m = await getJSON(GB(iso, lvl));
        const g = await getJSON(m.simplifiedGeometryGeoJSON || m.gjDownloadURL);
        g.features = g.features.filter((f) => f.geometry);
        g.features.forEach((f, i) => (f.properties = { id: String(f.properties.shapeID || f.properties.shapeName || i), name: f.properties.shapeName || "Unnamed" }));
        if (lvl === "ADM0") g.features = g.features.slice(0, 1).map((f) => Object.assign(f, { properties: { id: f.properties.id, name: S.country.name } }));
        const canon = (m.boundaryCanonical || "").toLowerCase();
        g.units = lvl === "ADM0" ? "areas" : /^[a-z -]+s$/.test(canon) && !/unknown|level/.test(canon) ? canon : lvl === "ADM2" ? "districts" : "provinces";
        g.unit = g.units.replace(/ies$/, "y").replace(/s$/, "");
        return g;
      } catch (e) { last = e; }
    }
    throw last;
  }
  function flyToCountry() {
    const row = (S.countries || []).find((r) => r[0] === S.country.iso);
    let b = row && row[4] ? [[row[4][0], row[4][1]], [row[4][2], row[4][3]]] : null;
    if (!b && S.adm && S.adm.features && S.adm.features.length) b = bboxOf({ coordinates: S.adm.features.map((f) => f.geometry.coordinates) });
    if (!b) return false;
    const cam = map.cameraForBounds(b, { padding: { top: 100, bottom: 60, left: 420, right: 80 } });
    if (cam) fly(Object.assign(cam, { pitch: 0, bearing: 0, duration: 1600, essential: true }));
    return !!cam;
  }
  async function selectCountry(iso, name) {
    closeCountries();
    closeCard();
    closeSuggest();
    if (iso === S.country.iso && iso !== "BRA") { showStart(); renderStart(); flyToCountry(); return; }
    clearForeignSelection();
    S.country = { iso, name };
    $("country-name").textContent = name;
    $("q").value = "";
    $("q").placeholder = isBR() ? BR_PLACEHOLDER : `Counties in ${name}: click to list, type to filter`;
    $("q").setAttribute("aria-label", isBR() ? "Search a county or CEP" : `Search counties in ${name}`);
    $("back-label").textContent = isBR() ? "All counties" : name;
    $("map").setAttribute("aria-label", `Satellite map of ${name}`);
    map.getSource("adm").setData(fc());
    S.adm = null;
    showStart();
    renderStart();
    if (isBR()) { fly(Object.assign({ duration: 1600 }, HOME)); return; }
    const flew = flyToCountry();
    const row = (S.countries || []).find((r) => r[0] === iso);
    try {
      const g = await loadAdm(iso, row && row[3]);
      if (S.country.iso !== iso) return;
      S.adm = g;
      map.getSource("adm").setData(g);
      $("q").placeholder = `${g.units[0].toUpperCase() + g.units.slice(1)} in ${name}: click to list, type to filter`;
      if (!flew) flyToCountry();
      if (document.activeElement === $("q")) onSearchInput();
    } catch (e) {
      if (S.country.iso !== iso) return;
      S.adm = "error";
    }
    renderStart();
  }

  function foreignSuggest(v) {
    if (!S.adm) { renderSuggest([{ msg: `Loading the counties of ${S.country.name}...` }]); return; }
    if (S.adm === "error") { renderSuggest([{ msg: `County boundaries for ${S.country.name} could not be loaded.` }]); return; }
    const MAX = 300, n = norm(v), units = S.adm.units;
    const all = S.adm.features.map((f) => ({ id: packKey(S.country.iso, f.properties.id), name: f.properties.name, uf: "", f, k: norm(f.properties.name) }));
    const items = (n ? all.filter((it) => it.k.includes(n)) : all).sort((a, b) =>
      (S.counties[b.id] ? 1 : 0) - (S.counties[a.id] ? 1 : 0) || (n ? b.k.startsWith(n) - a.k.startsWith(n) : 0) || a.name.localeCompare(b.name));
    if (!items.length) { renderSuggest([{ msg: `No ${S.adm.unit} in ${S.country.name} matches that name.` }]); return; }
    const head = n ? `${F.int(items.length)} of ${F.int(all.length)} ${units} match` : `${F.int(all.length)} ${all.length === 1 ? S.adm.unit : units} in ${S.country.name}. Type to filter.`;
    const out = [{ msg: head }].concat(items.slice(0, MAX));
    if (items.length > MAX) out.push({ msg: `Showing the first ${MAX}. Type to narrow the list.` });
    renderSuggest(out);
  }
  function selectForeign(feat) {
    if (!feat) return;
    const key = packKey(S.country.iso, feat.properties.id);
    S.county = key;
    S.foreign = feat;
    renderCounty(key, `${feat.properties.name}, ${S.country.name}`);
    closeSuggest();
    map.getSource("csel").setData(fc([feat]));
    const has = !!S.counties[key];
    const cam = map.cameraForBounds(bboxOf(feat.geometry), { padding: { top: 120, bottom: 60, left: 420, right: 80 } });
    if (cam) fly(Object.assign(cam, { pitch: has ? 50 : 20, bearing: has ? -12 : 0, duration: 1600, essential: true }));
  }

  /* imported packs: built in this browser (import-worker.js) and kept in IndexedDB,
     plus any shipped with the site in data/regions/<key>/ (written by src/farmfinder/region_import.py) */
  const idb = (mode, fn) => new Promise((res, rej) => {
    const open = indexedDB.open("barnwatch", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("packs", { keyPath: "entry.key" });
    open.onerror = () => rej(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("packs", mode), r = fn(tx.objectStore("packs"));
      tx.oncomplete = () => { open.result.close(); res(r && r.result); };
      tx.onerror = () => { open.result.close(); rej(tx.error); };
    };
  });
  async function loadPacks() {
    const [shipped, local] = await Promise.all([
      getJSON("data/regions/index.json").catch(() => []),
      idb("readonly", (s) => s.getAll()).catch(() => []),
    ]);
    await Promise.allSettled(shipped.map(addPack));
    (local || []).forEach((p) => { try { addPackData(p); } catch (e) { /* skip a damaged entry */ } });
    renderCountries();
    renderStart();
  }
  async function addPack(e) {
    const base = `data/regions/${encodeURIComponent(e.key)}/`, v = "?v=" + encodeURIComponent(e.created || "");
    const [st, wa, ro, bd, me] = await Promise.all(["structures.geojson", "walls.geojson", "roofs.geojson", "boundary.geojson", "meta.json"].map((f) => getJSON(base + f + v)));
    addPackData({ entry: e, structures: st, walls: wa, roofs: ro, boundary: bd, meta: me });
  }
  function addPackData({ entry: e, structures: st, walls: wa, roofs: ro, boundary: bd, meta: me }) {
    S.props = S.props.filter((p) => p.county_id !== e.key);
    const props = st.features.map((f) => f.properties);
    props.forEach((p) => { p.label = p.id.split(":").pop(); S.byId[p.id] = p; });
    S.props = S.props.concat(props);
    S.packs = S.packs.filter((p) => p.key !== e.key).concat([{ ...e, meta: me, walls: wa.features, roofs: ro.features, boundary: bd.features }]);
    S.counties[e.key] = { name: `${e.name}, ${e.country}`, count: props.length, levels: me.levels, iso3: e.iso3,
      boundary: Object.assign({}, bd.features[0], { properties: { id: String(e.region_id), name: e.name } }) };
    refreshMapData();
  }
  function refreshMapData() {
    if (!map.getSource("pts")) return;
    map.getSource("pts").setData(fc(S.props.map(ptFeature)));
    map.getSource("walls").setData(fc(S.base.walls.features.concat(...S.packs.map((p) => p.walls))));
    map.getSource("roofs").setData(fc(S.base.roofs.features.concat(...S.packs.map((p) => p.roofs))));
    map.getSource("packb").setData(fc([].concat(...S.packs.map((p) => p.boundary))));
  }

  /* import and help panels */
  function openHelp(tab) {
    ["import", "key"].forEach((t) => {
      $("tab-" + t).setAttribute("aria-selected", String(t === tab));
      $("tab-" + t).tabIndex = t === tab ? 0 : -1;
      $("hp-" + t).hidden = t !== tab;
    });
    openDialog("help");
    $("tab-" + tab).focus();
    $("help").scrollTop = 0;
  }
  function clearForeignSelection() { S.foreign = null; }
  function renderWorld() {
    const list = Object.entries(S.counties).filter(([, c]) => c.iso3 === S.country.iso);
    const units = S.adm && S.adm.units ? S.adm.units : "counties";
    const unit = S.adm && S.adm.unit ? S.adm.unit : "county";
    const name = S.country.name;
    $("w-title").textContent = name;
    $("w-status").textContent = S.adm === "error" ? `The ${units} of ${name} could not be loaded. Check the connection and pick the country again.`
      : !S.adm ? `Loading the ${units} of ${name}...`
        : list.length ? `Barns are mapped in ${plural(list.length, "imported " + unit, "imported " + units)} of ${name}. They are listed first in the search bar.`
          : `No barns are mapped in ${name} yet. Import any ${unit} to map its barns.`;
    $("w-unit").textContent = (/^[aeiou]/.test(unit) ? "an " : "a ") + unit;
  }
  function openDialog(id) { $(id).hidden = false; $("scrim").hidden = false; const f = $(id).querySelector("input, button.close"); if (f) f.focus(); }
  function closeDialog(id) { $(id).hidden = true; $("scrim").hidden = $("imp").hidden && $("help").hidden; }
  function impMsg(t, err) { $("imp-msg").textContent = t; $("imp-msg").classList.toggle("err", !!err); $("imp-msg").hidden = !t; }
  async function openImport() {
    const f = S.foreign;
    if (!f) return;
    $("imp-title").textContent = `${f.properties.name}, ${S.country.name}`;
    $("imp-log").textContent = "";
    $("imp-log").hidden = true;
    impMsg(S.importing ? `An import of ${S.importing} is still running. Wait for it to finish.` : "");
    $("imp-go").disabled = !!S.importing;
    openDialog("imp");
  }
  // The import runs in a Web Worker in this browser. The key goes only to Google; it is never stored.
  async function startImport(ev) {
    ev.preventDefault();
    if (S.importing) return;
    const file = $("imp-key").files[0], project = $("imp-project").value.trim(), token = $("imp-token").value.trim();
    let auth = null;
    if (file) {
      let sa;
      try { sa = JSON.parse(await file.text()); } catch (e) { return impMsg("That file is not valid JSON. Choose the .json key file you downloaded.", true); }
      if (sa.type !== "service_account") return impMsg("That file is not a service-account key. Open Help to see how to create one.", true);
      auth = { sa, project: project || null };
    } else if (token) {
      if (!project) return impMsg("An access token also needs your Google Cloud project ID.", true);
      auth = { token, project };
    } else return impMsg("Choose your key file, or paste an access token and project ID.", true);
    const f = S.foreign, country = S.country;
    const req = { iso3: country.iso, country: country.name, region_id: f.properties.id, name: f.properties.name, geometry: f.geometry };
    const lines = [], w = new Worker("import-worker.js");
    S.importing = f.properties.name;
    $("imp-go").disabled = true;
    impMsg("Downloading and processing in this browser. This can take several minutes; you can keep using the map, but keep this tab open.");
    const finish = (msg, err) => { w.terminate(); S.importing = null; $("imp-go").disabled = false; impMsg(msg, err); };
    w.onmessage = async ({ data: m }) => {
      if (m.type === "log") {
        lines.push(m.line);
        $("imp-log").hidden = false;
        $("imp-log").textContent = lines.slice(-14).join("\n");
        $("imp-log").scrollTop = $("imp-log").scrollHeight;
      } else if (m.type === "error") finish(m.message, true);
      else if (m.type === "done") {
        const e = m.pack.entry;
        let saved = true;
        try { await idb("readwrite", (s) => s.put(m.pack)); } catch (err) { saved = false; }
        addPackData(m.pack);
        finish(`Done. ${plural(e.structures, "barn", "barns")} mapped in ${e.name}.${saved ? "" : " This browser would not save it, so it will be gone after a reload."}`);
        renderCountries();
        renderStart();
        if (S.county === e.key && S.foreign) selectForeign(S.foreign);
      }
    };
    w.onerror = (e) => finish(`The importer stopped: ${e.message || "unknown error"}.`, true);
    w.postMessage({ req, auth });
    auth = null;
    $("imp-key").value = "";
    $("imp-token").value = "";
  }

  function wireWorld() {
    $("country-btn").addEventListener("click", () => ($("cpop").hidden ? openCountries() : closeCountries()));
    $("cq").addEventListener("input", renderCountries);
    $("cq").addEventListener("keydown", (e) => {
      const lis = [...$("clist2").querySelectorAll("li[role=option]")];
      if (e.key === "Enter" && lis.length) { e.preventDefault(); const li = lis.find((l) => l.classList.contains("kb")) || lis[0]; selectCountry(li.dataset.iso, li.dataset.name); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!lis.length) return;
        const i = lis.findIndex((l) => l.classList.contains("kb"));
        const n = (i + (e.key === "ArrowDown" ? 1 : lis.length - 1) + (i < 0 && e.key === "ArrowUp" ? 1 : 0)) % lis.length;
        lis.forEach((l, k) => l.classList.toggle("kb", k === n));
        lis[n].scrollIntoView({ block: "nearest" });
      }
    });
    $("clist2").addEventListener("mousedown", (e) => { const li = e.target.closest("li[role=option]"); if (li) { e.preventDefault(); selectCountry(li.dataset.iso, li.dataset.name); } });
    document.addEventListener("click", (e) => { if (!e.target.closest(".country")) closeCountries(); });
    $("county-body").addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]");
      if (b && b.dataset.act === "import") openImport();
    });
    document.addEventListener("click", (e) => { const b = e.target.closest("[data-help]"); if (b) openHelp(b.dataset.help); });
    $("help-btn").addEventListener("click", () => openHelp("import"));
    ["import", "key"].forEach((t) => $("tab-" + t).addEventListener("click", () => openHelp(t)));
    $("help-tabs").addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") openHelp($("tab-import").getAttribute("aria-selected") === "true" ? "key" : "import");
    });
    $("imp-close").addEventListener("click", () => closeDialog("imp"));
    $("help-close").addEventListener("click", () => closeDialog("help"));
    $("scrim").addEventListener("click", () => { closeDialog("help"); closeDialog("imp"); });
    $("imp-form").addEventListener("submit", startImport);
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
    S.base = { walls: walls || fc(), roofs: roofs || fc() };
    getJSON("data/world/countries.json").then((c) => { S.countries = c; renderCountries(); }).catch(() => { S.countries = [["BRA", "Brazil", ""]]; });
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
      loadPacks().then(async () => {
        const iso = params.get("country");
        if (iso && iso.toUpperCase() !== "BRA") {
          const row = (S.countries || []).find((r) => r[0] === iso.toUpperCase());
          await selectCountry(iso.toUpperCase(), row ? row[1] : iso.toUpperCase());
        }
        if (b && !S.selected && S.byId[b]) openCard(b, true);
      });
    };
    if (map.loaded()) ready(); else map.once("load", ready);
  }
  init();
})();
