#!/usr/bin/env python3
"""
PPI series investigation, Step 2 (docs/specs/growth-inflation-indicator-gaps-
decisions.md). Report-only: computes what percentile each of PPIACO's current
hardcoded thresholds represents within PPIACO's own 2010-today history, then
reports the PPIFIS-spliced value at that SAME percentile. Does not write
anywhere, does not change any live constant -- output is logged in the
decisions file and reported to the coordinator for Scott's review.

Inputs (both already fetched/ingested, not re-fetched here):
  - ppiaco_raw.csv: PPIACO raw monthly index levels, FRED fredgraph.csv export
  - ppi_spliced_yoy.json: ppi_final_demand_spliced_history table dump
    (PPIFIS from 2010-11-01, WPSFD49207 before), period_date/yoy_pct

Usage: python3 scripts/ppi-threshold-recalibration.py <path-to-ppiaco_raw.csv> <path-to-ppi_spliced_yoy.json>
"""
import sys, json, csv
from datetime import date

WINDOW_START = "2010-01-01"  # same 2010-today window for both series, per instruction


def load_ppiaco_levels(csv_path):
    levels = {}
    with open(csv_path) as f:
        for row in csv.DictReader(f):
            d, v = row["observation_date"], row["PPIACO"]
            if v in (".", ""):
                continue
            levels[d] = float(v)
    return levels


def yoy_series(levels):
    out = {}
    for d, v in levels.items():
        y, m, _ = d.split("-")
        ya_key = f"{int(y) - 1}-{m}-01"
        if ya_key in levels and levels[ya_key] != 0:
            out[d] = round((v / levels[ya_key] - 1) * 100, 4)
    return out


def pp3m_series(yoy):
    """3-month point change of a YoY-rate series: today's YoY minus the YoY
    reading 3 calendar months ago -- exact shape of production's usePP3m/
    getPP3m (yoy_monthly_with_3m's obs[0] vs obs[3])."""
    out = {}
    dates = sorted(yoy.keys())
    idx = {d: i for i, d in enumerate(dates)}
    for d in dates:
        y, m, _ = d.split("-")
        y, m = int(y), int(m)
        m3 = m - 3
        y3 = y
        if m3 <= 0:
            m3 += 12
            y3 -= 1
        key3 = f"{y3}-{m3:02d}-01"
        if key3 in yoy:
            out[d] = round(yoy[d] - yoy[key3], 4)
    return out


def percentile_of_value(values, x):
    """% of the distribution <= x (inclusive), linear, no interpolation beyond
    that -- simple empirical CDF, matches how "what percentile is 0/3/6/-1/+1
    today" is normally meant."""
    values = sorted(values)
    n = len(values)
    if n == 0:
        return None
    below_or_equal = sum(1 for v in values if v <= x)
    return round(below_or_equal / n * 100, 2)


def value_at_percentile(values, pct):
    """Inverse: the value at a given percentile of this distribution (nearest-
    rank method on sorted values)."""
    values = sorted(values)
    n = len(values)
    if n == 0:
        return None
    rank = max(0, min(n - 1, round(pct / 100 * (n - 1))))
    return values[rank]


def filter_window(d):
    return {k: v for k, v in d.items() if k >= WINDOW_START}


def main():
    ppiaco_csv_path, spliced_json_path = sys.argv[1], sys.argv[2]

    ppiaco_levels = load_ppiaco_levels(ppiaco_csv_path)
    ppiaco_yoy_all = yoy_series(ppiaco_levels)
    ppiaco_pp3m_all = pp3m_series(ppiaco_yoy_all)
    ppiaco_yoy = filter_window(ppiaco_yoy_all)
    ppiaco_pp3m = filter_window(ppiaco_pp3m_all)

    with open(spliced_json_path) as f:
        spliced_rows = json.load(f)
    spliced_yoy_all = {r["period_date"]: float(r["yoy_pct"]) for r in spliced_rows}
    spliced_pp3m_all = pp3m_series(spliced_yoy_all)
    spliced_yoy = filter_window(spliced_yoy_all)
    spliced_pp3m = filter_window(spliced_pp3m_all)

    print(f"PPIACO YoY, {WINDOW_START}+: n={len(ppiaco_yoy)}, min={min(ppiaco_yoy.values()):.2f}, max={max(ppiaco_yoy.values()):.2f}")
    print(f"PPIFIS-spliced YoY, {WINDOW_START}+: n={len(spliced_yoy)}, min={min(spliced_yoy.values()):.2f}, max={max(spliced_yoy.values()):.2f}")
    print(f"PPIACO pp3m, {WINDOW_START}+: n={len(ppiaco_pp3m)}, min={min(ppiaco_pp3m.values()):.2f}, max={max(ppiaco_pp3m.values()):.2f}")
    print(f"PPIFIS-spliced pp3m, {WINDOW_START}+: n={len(spliced_pp3m)}, min={min(spliced_pp3m.values()):.2f}, max={max(spliced_pp3m.values()):.2f}")
    print()

    level_spots = [
        ("statusFn healthy/watch boundary (fetch-macro-data + app/macro/page.jsx color band)", 0),
        ("statusFn watch/danger boundary (fetch-macro-data)", 3),
        ("app/macro/page.jsx color band upper (same numeric value as the watch/danger boundary)", 3),
        ("statusFn danger threshold", 6),
    ]
    print("=== LEVEL thresholds (YoY %, statusFn + macro-page color bands) ===")
    for label, old_val in level_spots:
        pct = percentile_of_value(ppiaco_yoy.values(), old_val)
        new_val = value_at_percentile(list(spliced_yoy.values()), pct)
        print(f"{label}: old={old_val} -> percentile={pct}% of PPIACO's own {WINDOW_START}+ history -> new (PPIFIS-spliced, same percentile)={new_val}")

    print()
    print("=== pp3m thresholds (near-term composite vote, triplicated across lib/simulatorKeys.js / fetch-macro-data / get-regime-analysis) ===")
    for old_val in (-1.0, 1.0):
        pct = percentile_of_value(ppiaco_pp3m.values(), old_val)
        new_val = value_at_percentile(list(spliced_pp3m.values()), pct)
        print(f"near-term vote threshold: old={old_val} -> percentile={pct}% of PPIACO's own {WINDOW_START}+ pp3m history -> new (PPIFIS-spliced, same percentile)={new_val}")


if __name__ == "__main__":
    main()
