# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# BlindSpotFarmFinder (app name: BarnWatch)

A Python pipeline finds barn-like building footprints in a fixed box in western Paraná, Brazil. A static web app (`viewer/`) shows them in 3D on a satellite globe with threat scores and an outbreak scenario. Visitors can import any other county in the world; the import runs entirely in their browser.

## Commands

Windows, Python venv at `.venv`. The project is installed editable (`pip install -e .`), and `make` uses `PY ?= .venv/Scripts/python`.

- All tests: `make test` (`.venv/Scripts/python -m pytest -x -q`)
- One test: `.venv/Scripts/python -m pytest tests/test_import_parity.py::test_browser_core_matches_python -q`
- Run the app: `.venv/Scripts/python scripts/serve.py --port 8000`, then open http://localhost:8000/. Plain `http.server` works for everything except importing, because the import needs the `/ms/` route.
- Brazil pipeline: `make candidates`, then `make check-regression`, `make viewer-data` and `scripts/build_app_data.py`. These need Earth Engine auth and `EE_PROJECT`; the Makefile exports the project ID.
- Country list and map frames: `scripts/build_world_data.py`, which writes `viewer/data/world/countries.json`.
- `tests/test_import_parity.py` and `tests/test_worker.py` need `node` on PATH. Without it they are skipped.
- No build step and no linter. Deploy is Netlify: `netlify.toml` publishes `viewer/`.

## Architecture

**Brazil pipeline** (`src/farmfinder/`, `scripts/run_pipeline.py`):
- Google and Microsoft footprints are processed separately in EPSG:5880, using the frozen rules in `config.yaml`: density exclusion, barn shape, WorldCover built-up exclusion, then 60 m groups and tiers A, B and other.
- `scripts/build_app_data.py` merges the two sources. A Microsoft footprint overlapping a Google one by more than 5% is a duplicate.
- It scores 6 percentile factors (`WEIGHTS`, `LEVELS`) and builds the 3D walls and roofs into `viewer/data/app/`. These files are committed and are what the site serves.
- `config.yaml` values are frozen. Do not tune them to hit `tests/regression_expected.json`.

**Viewer** (`viewer/`): vanilla JS with no bundler. `app.js` is one IIFE; MapLibre GL 5 (globe projection), proj4 and polygon-clipping are vendored in `viewer/vendor/` (see `VERSIONS.md`).
- **Brazil:** IBGE boundaries, ViaCEP search, and EPSG:5880 distances.
- **Other countries:**
  - county boundaries are loaded live from geoBoundaries
  - distances are great-circle (`haversineKm`, `geoRing`)
  - imported barn properties carry `country` and `crs`; the Brazil-only disease notes are shown only when `!p.country`

**Browser import** (no backend):
- `import-worker.js` runs in a Web Worker and handles the network side:
  - it signs a service-account JWT with Web Crypto, or takes a pasted access token
  - it calls the Earth Engine REST API directly, with hand-built expressions in the Python client's serialized form
  - it reads Microsoft footprints through the same-origin `/ms/global-buildings/*` route, because Microsoft's server sends no CORS headers; `netlify.toml` proxies that route in production and `scripts/serve.py` mirrors it locally
- `import-core.js` is network-free and runs in both the browser and Node. It holds the rules, geometry, merge, scoring and pack building.
- Finished packs are stored in IndexedDB (database `barnwatch`, store `packs`). Packs in `viewer/data/regions/` (gitignored) are also loaded.

**Parity rule.** `src/farmfinder/region_import.py` is the Python reference for the browser importer, and `import-core.js` is a line-for-line port. Change both together; the tests catch drift.
- `viewer/data/world/rules.json` holds the browser's copy of the rules. `test_rules_match_python` checks it against `config.yaml` and the Python constants.
- `test_import_parity.py` runs both importers on the same synthetic county.
- `test_worker.py` checks the Earth Engine requests against `tests/data/ee_expressions.json`, which was captured from `ee.serializer`.
- Geometry maths on UTM coordinates must stay precise: measure from a nearby base point, as GEOS does.
- The JS `packKey` must equal Python `region_key`.

## Design goal

The app should look like a data-journalism or mission-control tool that someone designed with care. It is confident, clean and visually striking on the map. It is not a startup landing page and not a Windows-era form.

## Layout

- Full-bleed map.
- Floating left panel, about 360px wide. It holds the controls, the counts and the query results.
- Slim top bar. It holds the title and the status banner.
- Inside the panel, use generous spacing and a clear hierarchy:
  - One large number per source (the candidate count).
  - Small labels beneath each number.
  - A results table below.
- Panels have 8-12px rounded corners, soft shadows and subtle 1px borders. A slightly translucent background with a mild blur is allowed.
- Do not use any of these:
  - icon-in-a-circle blocks
  - a three-column feature row
  - a stepper
  - a fake footer

## Visual rules

- Never use purple or pink gradients, gradient text, or neon glows on text.
- Never use emojis, decorative icons or stock illustrations.
- Simple inline SVG icons are fine for toggles and close buttons.

## Motion

Keep motion small and purposeful, under 400ms.

- Clicking the map drops a query point. The radius ring expands from it, and the results fade into the table.
- Counts tick up when a query returns.
- Layer toggles fade footprints in and out.
- Nothing else moves. No looping animations, no parallax, no confetti, and no spinners over static files.

## Copy

- Write plain, specific copy. Use short sentences and the active voice.
- Banned words: revolutionize, seamless, powerful, leverage, cutting-edge, unlock, empower, journey, "AI-powered", "next-generation", game-changing.
- No exclamation marks and no emojis.
- No invented stats, testimonials, logos or team photos.
- No lorem ipsum. Use real data or clearly empty states.

## Design skills

Project skills live in `.claude/skills/`. Use them when building or reviewing UI:

- `frontend-design`, `ui-ux-pro-max`, `taste-skill`: direction, layout and type.
- `impeccable` (`/audit`, `/polish`), `hallmark`, `unslop`: remove generic or AI-looking output.
- `emil-design-eng`, `animate`, `review-animations`, `gsap-*`: motion. Follow the Motion rules above.

If a skill's advice conflicts with this file, this file wins.
