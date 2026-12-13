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
make viewer-serve   # then open http://localhost:8000/
```

`make` targets: `test`, `candidates`, `check-regression`, `viewer-data`, `viewer-test`, `viewer-serve`, `all`.

The pipeline runs in three stages: `scripts/run_pipeline.py load`, then `worldcover` (cached and resumable), then `candidates`.

## Explorer app

The explorer is a static page built with HTML, CSS and vanilla JS. MapLibre GL JS 5.24.1 and proj4js 2.12.1 are vendored in `viewer/vendor/`. It needs internet access for satellite imagery, county boundaries outside Parana, and CEP lookup.

- **Starting view.** A satellite globe of Brazil. Users search any of the 5,571 counties by name, or look up a CEP through ViaCEP. They can also open one of the 10 counties with mapped barns.
- **Barns.** The two footprint sources are merged into one set of 498 structures, with 105 duplicates removed. Each structure is drawn in 3D: walls from the real footprint and a stepped gable roof coloured by threat level.
- **Data cards.** Each structure has its own card showing its threat level (Low, Moderate, High or Severe, with a score out of 100), a breakdown of the six risk factors behind the level (including barn size), a likely housing type inferred from shape, the diseases that type carries with dated outbreak records and distances, neighbourhood counts and measurements.
- **Threat level.** A layout-based spread-risk score, built from percentile ranks of five factors:

  | Factor | Weight |
  |---|---|
  | Barns within 3 km | 30% |
  | Barns within 10 km | 20% |
  | Barn roof area within 3 km | 20% |
  | Group size | 15% |
  | Closeness of the nearest barn | 15% |

  The score is an estimate, not observed disease. The app says so in the status strip and on every card.
- **Outbreak scenario.** Users pick a site for a hypothetical confirmed case. The app draws the 3 km protection zone and 10 km surveillance zone used in the official response, counts the barns and housing area inside each, and lists the closest farms to visit first.

Source credits sit behind the map's "i" button. The footprint licences (CC BY 4.0 and ODbL) and the imagery terms require them.

Deep links for demos:
- `?county=<IBGE id>`
- `?barn=<id>`
- `?drill=<lon>,<lat>`

Rebuild the app data with `scripts/build_app_data.py` after `scripts/build_viewer_data.py`.

The EPSG:5880 definition in proj4js was checked against pyproj on 5 points. The largest difference was below 0.0001 m.

## Not done

These parts of the project were not run or built:

- Precision measurement: not measured.
- Cross-source agreement: not run.
- IBGE join: not run.
- Licences: not verified.

There is no classifier, no satellite imagery and no farm statistics.
