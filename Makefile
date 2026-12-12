PY ?= .venv/Scripts/python
export EE_PROJECT ?= awesome-flash-510515-b6

.PHONY: test candidates viewer-data viewer-test viewer-serve check-regression all

test:
	$(PY) -m pytest -x -q

candidates:
	$(PY) scripts/run_pipeline.py load
	$(PY) scripts/run_pipeline.py worldcover > data/work/worldcover.log 2>&1
	$(PY) scripts/run_pipeline.py candidates

check-regression:
	$(PY) scripts/check_regression.py

viewer-data:
	$(PY) scripts/build_viewer_data.py

viewer-test:
	$(PY) -m pytest -x -q tests/test_viewer_data.py tests/test_query_parity.py tests/test_smoke.py

viewer-serve:
	$(PY) scripts/build_app_data.py
	cd viewer && ../$(PY) -m http.server 8000

all: test candidates check-regression viewer-data viewer-test
