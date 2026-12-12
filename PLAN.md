# Farm Finder: build plan

## Context
Blind Spot Hackathon entry. A Python pipeline regenerates candidate barn-footprint buildings for one fixed box in western Parana, Brazil, from two open footprint datasets, analysed separately. A static, offline web app then shows them and answers "which candidates are within X km of this point?". The pasted prompt is the only source of truth. Design rules from CLAUDE.md apply: the pasted spec wins on conflict. Nothing outside the spec gets built.

## Phase 0 findings (read-only, done)
- Python 3.13.7. Only numpy is importable. Missing: geopandas, shapely, pyproj, pandas, scipy, pyyaml, requests, mercantile, earthengine-api, pytest, pyarrow.
- EE_PROJECT is unset. Project id from the prompt is `awesome-flash-510515-b6`. Earth Engine login is untested.
- Microsoft manifest loads (HTTP 200). Columns are Location, QuadKey, Url, Size, UploadDate. All 4 Brazil quadkeys are present: 210310032, 210310033, 210310210, 210310211. Release folder is 2026-02-03, uploaded 2026-02-23.
- Google footprints: no `data/raw/google/` yet. The user's 25 exported tiles are in `data/Blindspot-20261212T224951Z-1-001.zip` (`Blindspot/google_ob_001..025.geojson`, 25 files, about 39 MB unzipped). This replaces the export script path.
- Tools present: git, node v26, Chrome, Edge.
- Project root is not empty: it has CLAUDE.md, .claude/skills and .git.

## Decisions from the user
1. Claude creates a project `.venv` and installs the packages (overrides the no-install rule).
2. Google data comes from the zip above. Extract it into `data/raw/google/` (gitignored). No export script is run.
3. Use the live Microsoft manifest (2026-02-03). Do not report the release-date mismatch against the "2026-11-12" label.
4. Node and headless Chrome/Edge may be used freely: proj4js parity test and the 1920x1080 screenshot.

## Open points to carry forward
- The Google export format is unconfirmed: GeoJSON FeatureCollections as promised, or CSV with `.geo`. The loader handles both and prints the inventory. If the unique count after deduping on ff_id is not 117604, STOP and report both numbers.
- Earth Engine is still needed for WorldCover sampling (section 4.2), even though the Google footprints are pre-downloaded. It needs `earthengine authenticate` and EE_PROJECT. The user must run the OAuth login. If `ee.Initialize` fails, STOP. Never switch projects. Never fill zeros.
- The "no silent drops" and "STOP on mismatch" rules stay in force.

## Approach (spec order)
1. Setup: create `.venv`, install the 11 packages, record versions. Set EE_PROJECT. Write PLAN.md. First commit: config.yaml, analysis.yaml, .gitignore (data/raw/, data/work/, viewer/data/restricted/), Makefile.
2. Pipeline, `src/farmfinder/`: geometry.py (box polygon with 100-vertex edges, EPSG:5880, measurements, axial orientation), google.py (zip-extracted loader, dedupe, count check), microsoft.py (manifest, mercantile quadkeys, download, parse, clip, disjoint-skip count), worldcover.py (chunks of 500, 3 retries, parquet cache keyed by hash, background log), candidates.py (steps 4.4.1-10, union-find clusters, tiers), summary.py (CSV, run_manifest.json, PNG overlays). Then tests for the pipeline.
3. GATE P1 (loads and counts) and GATE P2 (candidates plus regression diff table). Report differences against the targets in `tests/regression_expected.json`. Do not tune. Name 4.4 steps 3 and 5 as the likely cause.
4. `scripts/build_viewer_data.py` writes summary.json, public/grid.json, restricted/*.geojson and INTEGRITY.json into `viewer/data/`. Add the viewer data tests. GATE V1.
5. Viewer, static HTML/CSS/vanilla JS, with Leaflet (SVG) and proj4js vendored and versions read from the files. Files: index.html, style.css, app.js (under 600 lines), query.js, format.js. Build against fixtures in both modes. Take the headless screenshot and run the proj4js parity test with node. GATE V2, then at most 2 refinement rounds. Use the impeccable, hallmark and unslop skills for review.
6. Switch to real data, run all tests (`pytest -x -q`, query parity, smoke with curl), commit.

## Critical files
config.yaml, analysis.yaml, Makefile, src/farmfinder/*.py, scripts/build_viewer_data.py, tests/, viewer/{index.html,style.css,app.js,query.js,format.js,vendor/}, README.md, PLAN.md.

## Verification
- `make test` (`pytest -x -q`), `make check-regression` (diff table), `make all`.
- INTEGRITY.json flags all true. Smoke test serves `viewer/` and every referenced file returns 200.
- Query parity: JS vs Python on 5 fixed points (counts exact, distance within 1 m).
- proj4js vs pyproj on 5 points within 1 m, run with node.
- 1920x1080 screenshot in both modes checked against section 8.
