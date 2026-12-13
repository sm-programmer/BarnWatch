# Farm Finder

Candidate barn footprints for one fixed box in western Parana, Brazil, and a radius query over them. Built for the Blind Spot Hackathon.

The tool answers one question: given a point, which candidates are within X km of it?

It is not a farm directory. A candidate is a building footprint that matches a barn-like shape after exclusions. A footprint cannot tell you the species (poultry or pig) or the scale of a farm.

## Data

- **Google Open Buildings v3.** 25 tiles were exported from Earth Engine to Drive and placed in `data/raw/google/`. There are 117,604 unique footprints. The export has no `confidence` column, so the pipeline sets confidence to 1.0 for every Google row. This is an assumed value, not a measured one, and the run manifest records it that way.
- **Microsoft GlobalML Building Footprints, Brazil.** Release 2026-02-03, taken from the live manifest. The box covers quadkeys 210310032, 210310033, 210310210 and 210310211.
- **ESA WorldCover v200.** The pipeline samples the `Map` band at each footprint's representative point through Earth Engine.

All geometry work uses EPSG:5880 (SIRGAS 2000 / Brazil Polyconic). WGS84 is used only for source APIs, quadkeys, WorldCover sampling and map display.

## Results of this run

| | Google v3 | Microsoft 2026-02-03 |
|---|---|---|
| Footprints in box | 117,604 | 68,632 |
| After exclusions | 11,578 | 13,893 |
| Candidates (buildings) | 251 | 352 |
| Groups A / B / other | 11 / 155 / 5 | 19 / 228 / 4 |

The two sources are analysed separately and never added together. `make check-regression` compares these numbers with an earlier exploratory run. 15 metrics differ, most visibly the "other" group counts. The likely cause is the implementation choices in spec section 4.4 steps 3 and 5: the anchor point, and the density count, which includes the point itself and uses all footprints. No thresholds were tuned to match.

## Run it

```
python -m venv .venv
.venv/Scripts/python -m pip install geopandas shapely pyproj pandas numpy scipy pyyaml requests mercantile earthengine-api pytest pyarrow matplotlib
.venv/Scripts/python -m pip install -e .
.venv/Scripts/earthengine authenticate
set EE_PROJECT=awesome-flash-510515-b6
make all            # or run the commands in the Makefile one by one
.venv/Scripts/python scripts/build_app_data.py
.venv/Scripts/python scripts/serve.py   # then open http://localhost:8000/
```

`scripts/serve.py` serves `viewer/` the way Netlify does, including the `/ms/` route that imports need. Plain `http.server` works for everything except importing.

## Deploy

The site is static and needs no backend. `netlify.toml` publishes `viewer/` and adds one proxy route, `/ms/global-buildings/*`, to Microsoft's footprint server, which does not allow cross-site reads. Connect the repository in Netlify; no build command is needed.

`make` targets: `test`, `candidates`, `check-regression`, `viewer-data`, `viewer-test`, `viewer-serve`, `all`.

The pipeline runs in three stages: `scripts/run_pipeline.py load`, then `worldcover` (cached and resumable), then `candidates`.

## Explorer app

The explorer is a static page built with HTML, CSS and vanilla JS. MapLibre GL JS 5.24.1 and proj4js 2.12.1 are vendored in `viewer/vendor/`. It needs internet access for satellite imagery, county boundaries outside Parana, and CEP lookup.

- **Starting view.** A satellite globe of Brazil. Users search any of the 5,571 counties by name, or look up a CEP through ViaCEP. They can also open one of the 10 counties with mapped barns.
- **Barns.** The two footprint sources are merged into one set of 498 structures, with 105 duplicates removed. Each structure is drawn in 3D: walls from the real footprint and a stepped gable roof coloured by threat level.
- **Data cards.** Each structure has its own card showing its threat level (Low, Moderate, High or Severe, with a score out of 100), a breakdown of the six risk factors behind the level (including barn size), a likely housing type inferred from shape, the diseases that type carries with dated outbreak records and distances, neighbourhood counts and measurements.
- **Threat level.** A layout-based spread-risk score, built from percentile ranks of six factors:

  | Factor | Weight |
  |---|---|
  | Barns within 3 km | 25% |
  | Barns within 10 km | 15% |
  | Barn roof area within 3 km | 15% |
  | Sheds on the same site | 15% |
  | Closeness of the nearest barn | 15% |
  | Size of the barn | 15% |

  The score is an estimate, not observed disease.
- **Outbreak scenario.** Users pick a site for a hypothetical confirmed case. The app draws the 3 km protection zone and 10 km surveillance zone used in the official response, counts the barns and housing area inside each, and lists the closest farms to visit first.

## Other countries

The country button left of the search box lists all 233 countries and territories and flies the map to the one picked. `scripts/build_world_data.py` writes the list with each country's best boundary level and a map frame (date-line safe, small outlying islands left out). For every country except Brazil, the search bar lists that country's counties, districts or provinces from geoBoundaries (fetched by the browser): click it to see them all, type to filter. Clicking a county on the map also works. Places with no subdivisions, such as Aruba, are one importable area. Brazil keeps its IBGE counties, CEP search and county list.

Outside Brazil the side panel holds the import steps and opens the help panel, which has two tabs: how to import data, and how to get an Earth Engine API key.

Barns are shipped for Brazil only. Any other county can be imported from its county page with **Import data**:

- **It runs in the visitor's browser.** `viewer/import-worker.js` runs in a Web Worker, so the map stays responsive. It reads Google Open Buildings footprints and WorldCover land cover from the Earth Engine REST API, and Microsoft footprints through the `/ms/` route. `viewer/import-core.js` applies the frozen rules in the county's UTM zone, merges the sources, scores the barns and builds 3D geometry.
- **Key.** The user gives a Google Earth Engine service-account key (.json). The browser signs a token request with it (Web Crypto) and sends it only to Google. Users of the Google Cloud CLI can paste an access token and project ID instead. The key is never stored or sent anywhere else. The **?** button in the top bar explains how to get one.
- **Storage.** A finished county is saved in the browser (IndexedDB) and loads on every visit from that browser. It is not shared between devices. Packs placed in `viewer/data/regions/` with an `index.json` (gitignored) are also loaded, for shipping imported counties with the site.
- **Same results as Python.** `src/farmfinder/region_import.py` is the reference implementation, and `import-core.js` is a line-for-line port. Tests check the two agree:
  - `tests/test_import_parity.py` runs both on the same synthetic county: the same barns, ids, groups, levels and counts, scores within 0.1.
  - `tests/test_worker.py` checks the Earth Engine requests against the Python client's (`tests/data/ee_expressions.json`), and the service-account signature.
  - `viewer/data/world/rules.json` holds the rules for the browser, and a test checks it against `config.yaml`.
- Differences from the Brazil pipeline are listed in each pack's `meta.json`: Google density uses Earth Engine centroids, land cover is sampled only for barn-shaped footprints outside dense areas, Google footprints need confidence of at least 0.70, invalid footprints are skipped and counted. Threat levels rank barns within the imported county only. Outbreak records are shown for Brazil only.
- Limits: counties up to 25,000 km² and 2,000,000 Google buildings. Very large or crowded counties can run out of browser memory.

Tested on Naranjal, Paraguay (632 km²): the Python importer gave 16 structures in about 10 s, with 5 cross-source duplicates merged. The browser code downloads the same 16,805 Microsoft footprints, identical one for one, in about 3 s.

Source credits sit behind the map's "i" button. The footprint licences (CC BY 4.0 and ODbL) and the imagery terms require them.

Deep links for demos:
- `?county=<IBGE id>`
- `?barn=<id>`
- `?drill=<lon>,<lat>` or `?drill=<barn id>`
- `?country=<ISO3>`

Rebuild the app data with `scripts/build_app_data.py` after `scripts/build_viewer_data.py`.

The EPSG:5880 definition in proj4js was checked against pyproj on 5 points. The largest difference was below 0.0001 m.

## Credits declaration


### Libraries shipped in the web app

Vendored in `viewer/vendor/`. Their licence files sit next to them, and `VERSIONS.md` gives the source of each.

| Library | Version | Used for | Licence |
|---|---|---|---|
| MapLibre GL JS | 5.24.1 | 3D globe map, barn extrusions | BSD 3-Clause |
| proj4js | 2.12.1 | Map projections (EPSG:5880, UTM) | MIT |
| polygon-clipping | 0.15.7 | Clipping footprints to county lines, overlap areas in the browser importer | MIT |

### Python libraries

Used by the pipeline, the data build scripts and the tests. Licences are as given in each installed package's metadata.

| Library | Version | Used for | Licence |
|---|---|---|---|
| earthengine-api | 1.7.56 | Google Open Buildings and WorldCover through Earth Engine | Apache 2.0 |
| geopandas | 1.2.1 | Reading and writing footprint files | BSD 3-Clause |
| shapely | 2.2.0 | Footprint geometry | BSD 3-Clause |
| pyproj | 3.8.0 | Projections | MIT |
| pandas | 3.1.2 | Tables | BSD 3-Clause |
| numpy | 2.5.5 | Arrays | BSD 3-Clause (with bundled 0BSD, MIT, Zlib and CC0 parts) |
| scipy | 1.18.1 | Neighbour search (cKDTree) | BSD 3-Clause |
| PyYAML | 6.0.4 | Reading `config.yaml` | MIT |
| requests | 2.34.2 | Downloads | Apache 2.0 |
| mercantile | 1.2.1 | Map tile quadkeys for Microsoft footprints | BSD 3-Clause |
| pyarrow | 26.0.1 | Parquet cache | Apache 2.0 |
| matplotlib | 3.11.2 | Summary plots | Matplotlib licence (PSF-based) |
| pytest | 9.2.0 | Tests | MIT |

### Datasets

| Dataset | Used for | Licence or terms |
|---|---|---|
| Google Open Buildings v3 | Building footprints | CC BY 4.0 (also offered under ODbL 1.0) |
| Microsoft Global ML Building Footprints, release 2026-02-03 | Building footprints | ODbL 1.0 |
| ESA WorldCover v200 (10 m) | Built-up land exclusion | CC BY 4.0 |
| IBGE boundaries and municipality list | Brazilian states and counties, county search | IBGE open data, free use with attribution |
| geoBoundaries (gbOpen) | Country outlines and county boundaries outside Brazil | Open licences listed per boundary in geoBoundaries metadata; gbOpen includes only boundaries with open licences |
| Outbreak records on the barn cards | Dated disease events with distances | Facts taken from public government and industry pages. Each record links to its source. |

### Map imagery and online services

| Service | Used for | Terms |
|---|---|---|
| Esri World Imagery and World Boundaries and Places | Satellite basemap and place labels | Esri terms of use, with attribution shown on the map (Esri, Maxar, Earthstar Geographics) |
| Google Earth Engine | Footprint and land-cover access, in the pipeline and the browser importer | Earth Engine terms of service; users supply their own key |
| ViaCEP | Brazilian postal code (CEP) lookup | Free public API |
| Netlify | Hosting, and the `/ms/` proxy to Microsoft's footprint server | Netlify terms of service |

Source credits are also shown in the app, behind the map's "i" button.

### AI tools

- **Claude Code (Anthropic), with the Claude Opus model.** Used as a coding and writing assistant throughout. It wrote and revised:
  - the Python pipeline and data build scripts
  - the web app (HTML, CSS and JavaScript)
  - the JavaScript port of the county importer that runs in the browser
- **Design skills for Claude Code** in `.claude/skills/`. These are instruction files that guided Claude Code's design and review of the interface. None of them is shipped in the app.

  | Skill | Licence |
  |---|---|
  | frontend-design | Apache 2.0 |
  | impeccable | Apache 2.0 |
  | hallmark | MIT |
  | unslop | CC BY 4.0 |
  | ui-styling | MIT |
  | gsap-* skills | MIT |
  | taste-skill (github.com/Leonxlnx/taste-skill) | MIT |
  | ui-ux-pro-max (github.com/nextlevelbuilder/ui-ux-pro-max-skill) | MIT |
