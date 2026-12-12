"""Compare outputs/t3_source_summary.csv with tests/regression_expected.json. Prints a diff table."""
import csv
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
exp = json.loads((ROOT / "tests/regression_expected.json").read_text())
rows = {r["source"]: r for r in csv.DictReader(open(ROOT / "outputs/t3_source_summary.csv"))}
print(f"{'source':10} {'metric':26} {'expected':>10} {'this run':>10} {'diff':>10}  status")
n_diff = 0
for src in ("google", "microsoft"):
    for k, e in exp[src].items():
        got = float(rows[src][k]) if rows.get(src) and rows[src].get(k) not in (None, "") else None
        if got is None:
            print(f"{src:10} {k:26} {e:>10} {'NOT RUN':>10} {'':>10}  MISSING")
            n_diff += 1
            continue
        tol = 0.0051 if isinstance(e, float) else 0
        ok = abs(got - e) <= tol
        n_diff += not ok
        print(f"{src:10} {k:26} {e:>10} {got:>10g} {got - e:>+10.4g}  {'SAME' if ok else 'DIFF'}")
print(f"{n_diff} differences. Likely cause: implementation choices in spec 4.4 steps 3 and 5 "
      "(anchor point, density counting itself and all footprints); also the Microsoft release.")
