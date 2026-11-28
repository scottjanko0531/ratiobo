#!/usr/bin/env python3
"""
Near-Term Inflation Signal Validation, Phase 0 (docs/specs/
nearterm-inflation-signal-validation.md / -decisions.md JC-1).

Reads the raw monthly panel nearterm-signal-backtest's own
phase0_nearTermInflationLongWindow export produces (fixtured at
tests/fixtures/nearterm-infl-validation/phase0-nearterm-inflation-longwindow.json)
and scores it under R1-R4 plus every pre-registered baseline. Pure, offline,
report-only -- no live constant touched.

Usage: python3 scripts/nearterm-infl-validation-phase0.py <path-to-fixture.json>
"""
import sys, json, math, random

NEARTERM_THRESH = 0.15  # unused directly (call already computed upstream), kept for reference
CPI_MIN_GAP = 1.00
DELTA_FLOOR = 0.10  # R2's "genuinely tiny moves excluded" threshold
HAC_MAXLAG = 2  # horizon - 1, 3-month horizon


def sign(x):
    if x is None:
        return None
    if x > 0:
        return 1
    if x < 0:
        return -1
    return 0


def rank_transform(values):
    """Average-rank transform (ties share the mean rank), 1-indexed."""
    n = len(values)
    order = sorted(range(n), key=lambda i: values[i])
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg_rank = (i + 1 + j + 1) / 2.0
        for k in range(i, j + 1):
            ranks[order[k]] = avg_rank
        i = j + 1
    return ranks


def pearson(x, y):
    n = len(x)
    xbar = sum(x) / n
    ybar = sum(y) / n
    sxy = sum((x[i] - xbar) * (y[i] - ybar) for i in range(n))
    sxx = sum((x[i] - xbar) ** 2 for i in range(n))
    syy = sum((y[i] - ybar) ** 2 for i in range(n))
    if sxx == 0 or syy == 0:
        return None
    return sxy / math.sqrt(sxx * syy)


def ols_slope_hac_tstat(x, y, max_lag):
    """Simple OLS y = a + b*x + e; Newey-West HAC SE of b (Bartlett kernel),
    standard sandwich-estimator form. Returns (b_hat, se_hac, t_stat)."""
    n = len(x)
    xbar = sum(x) / n
    ybar = sum(y) / n
    xdm = [xi - xbar for xi in x]
    ydm = [yi - ybar for yi in y]
    sxx = sum(xd ** 2 for xd in xdm)
    sxy = sum(xdm[i] * ydm[i] for i in range(n))
    b_hat = sxy / sxx
    a_hat = ybar - b_hat * xbar
    resid = [y[i] - (a_hat + b_hat * x[i]) for i in range(n)]
    u = [xdm[i] * resid[i] for i in range(n)]  # score contributions

    # Newey-West "meat": gamma_0 + 2 * sum_k w(k) * gamma_k
    gamma0 = sum(ui ** 2 for ui in u) / n
    meat = gamma0
    for k in range(1, max_lag + 1):
        w = 1 - k / (max_lag + 1)
        gamma_k = sum(u[t] * u[t - k] for t in range(k, n)) / n
        meat += 2 * w * gamma_k
    # Var(b_hat) = n * meat / sxx^2 (standard HAC sandwich for a simple
    # regression through one regressor, demeaned)
    var_b = n * meat / (sxx ** 2)
    se_hac = math.sqrt(var_b) if var_b > 0 else None
    t_stat = (b_hat / se_hac) if se_hac else None
    return b_hat, se_hac, t_stat


def wilson_ci(hits, n):
    if n == 0:
        return None
    z = 1.96
    phat = hits / n
    denom = 1 + z * z / n
    center = phat + z * z / (2 * n)
    margin = z * math.sqrt(phat * (1 - phat) / n + z * z / (4 * n * n))
    r1 = lambda x: round(x * 1000) / 10
    return {"low": r1((center - margin) / denom), "high": r1((center + margin) / denom)}


def main():
    fixture_path = sys.argv[1]
    data = json.load(open(fixture_path))
    rows = data["results"]
    n_total = len(rows)

    # ---- 0c: outcome decomposition (all months with a resolvable outcome) ----
    resolvable = [r for r in rows if r["actualDirection"] is not None]
    n_resolvable = len(resolvable)
    up_share = sum(1 for r in resolvable if r["actualDirection"] == "up") / n_resolvable
    down_share = sum(1 for r in resolvable if r["actualDirection"] == "down") / n_resolvable
    flat_share = sum(1 for r in resolvable if r["actualDirection"] == "flat") / n_resolvable

    print("=== 0c: outcome decomposition (all months with a resolvable 3mo-ahead outcome) ===")
    print(f"n = {n_resolvable} (of {n_total} total months in window)")
    print(f"up:   {sum(1 for r in resolvable if r['actualDirection']=='up')} ({up_share*100:.1f}%)")
    print(f"down: {sum(1 for r in resolvable if r['actualDirection']=='down')} ({down_share*100:.1f}%)")
    print(f"flat: {sum(1 for r in resolvable if r['actualDirection']=='flat')} ({flat_share*100:.1f}%)")
    print()

    # ---- R1: existing rule ----
    r1_sample = [r for r in rows if r["call"] is not None and r["actualDirection"] is not None]
    r1_n = len(r1_sample)
    r1_hits = sum(1 for r in r1_sample if r["call"] == r["actualDirection"])
    r1_rate = r1_hits / r1_n * 100
    r1_ci = wilson_ci(r1_hits, r1_n)
    print("=== R1 (existing rule, three-way, +-1.00pp band) ===")
    print(f"n={r1_n}, hits={r1_hits}, hitRate={r1_rate:.1f}%, Wilson CI {r1_ci}")
    print("  (sanity check against already-reported 22.5%/n=227 -- must match)")
    print()

    # ---- R1 baselines ----
    r1_up = sum(1 for r in r1_sample if r["actualDirection"] == "up")
    r1_down = sum(1 for r in r1_sample if r["actualDirection"] == "down")
    r1_flat = sum(1 for r in r1_sample if r["actualDirection"] == "flat")
    print("=== 0e: R1 baselines (same n as R1 above) ===")
    print(f"always-flat: {r1_flat}/{r1_n} = {r1_flat/r1_n*100:.1f}%  (ceiling the current scoring rewards -- composite structurally can't do this)")
    print(f"always-up:   {r1_up}/{r1_n} = {r1_up/r1_n*100:.1f}%")
    print(f"always-down: {r1_down}/{r1_n} = {r1_down/r1_n*100:.1f}%")
    print()

    # ---- R2: direction-only, |delta| > 0.10, call != null ----
    r2_sample = [r for r in rows if r["call"] is not None and r["delta"] is not None and abs(r["delta"]) > DELTA_FLOOR]
    r2_n = len(r2_sample)
    r2_hits = sum(1 for r in r2_sample if sign(1 if r["call"] == "up" else -1) == sign(r["delta"]))
    r2_rate = r2_hits / r2_n * 100
    r2_ci = wilson_ci(r2_hits, r2_n)
    print("=== R2 (direction-only, |actual delta| > 0.10pp) ===")
    print(f"n={r2_n}, hits={r2_hits}, hitRate={r2_rate:.1f}%, Wilson CI {r2_ci}")
    r2_up_rate = sum(1 for r in r2_sample if r["delta"] > 0) / r2_n * 100
    print(f"0e baseline -- base rate of up-moves in this sample: {r2_up_rate:.1f}%")
    print()

    # ---- R3: R1 restricted to non-flat outcome ----
    r3_sample = [r for r in r1_sample if r["actualDirection"] != "flat"]
    r3_n = len(r3_sample)
    r3_hits = sum(1 for r in r3_sample if r["call"] == r["actualDirection"])
    r3_rate = r3_hits / r3_n * 100 if r3_n else None
    r3_ci = wilson_ci(r3_hits, r3_n) if r3_n else None
    print("=== R3 (R1's sample, flat months dropped from the denominator) ===")
    print(f"n={r3_n}, hits={r3_hits}, hitRate={r3_rate:.1f}%, Wilson CI {r3_ci}")
    print()

    # ---- R4: Spearman IC + HAC t-stat ----
    r4_sample = [r for r in rows if r["score"] is not None and r["delta"] is not None]
    r4_n = len(r4_sample)
    scores = [r["score"] for r in r4_sample]
    deltas = [r["delta"] for r in r4_sample]
    rank_scores = rank_transform(scores)
    rank_deltas = rank_transform(deltas)
    rho = pearson(rank_scores, rank_deltas)
    b_hat, se_hac, t_stat = ols_slope_hac_tstat(rank_scores, rank_deltas, HAC_MAXLAG)
    print("=== R4 (Spearman IC between continuous composite score and realized delta) ===")
    print(f"n={r4_n}, Spearman rho={rho:.4f}")
    print(f"HAC (Newey-West, Bartlett, lag={HAC_MAXLAG}) slope={b_hat:.4f}, se={se_hac:.4f}, t-stat={t_stat:.3f}")
    print(f"  |t| >= 2 would indicate significance; |t| = {abs(t_stat):.3f}")
    print()

    # ---- Persistence baseline: sign(delta[i]) predicts sign(delta[i+3]) ----
    # rows are one-per-month, monotonically increasing issueDate; delta[i] is
    # the realized change ending AT rows[i]'s issueDate+3mo -- so "the last
    # 3-month delta as of row i+3's issue date" is literally delta[i].
    persist_pairs = []
    for i in range(len(rows) - 3):
        last_delta = rows[i]["delta"]
        next_delta = rows[i + 3]["delta"]
        if last_delta is not None and next_delta is not None and abs(next_delta) > DELTA_FLOOR:
            persist_pairs.append((last_delta, next_delta))
    p_n = len(persist_pairs)
    p_hits = sum(1 for last, nxt in persist_pairs if sign(last) == sign(nxt))
    p_rate = p_hits / p_n * 100
    p_ci = wilson_ci(p_hits, p_n)
    print("=== 0e: persistence baseline (sign of last 3mo delta predicts sign of next 3mo delta) ===")
    print(f"n={p_n} (same R2-style |delta|>0.10 filter on the OUTCOME side), hits={p_hits}, hitRate={p_rate:.1f}%, Wilson CI {p_ci}")
    print()

    # ---- Random baseline: Monte Carlo, call-frequency-matched ----
    # Spec wording: "a random up/down caller matched to the composite's own
    # actual call-frequency split (how often it calls up vs down vs
    # no-call)". The real composite's up/down/no-call split is a property of
    # the FULL window (not of an already-call-filtered sample, which by
    # construction has no "no-call" rows left in it) -- so each draw gives
    # the synthetic caller its own independent up/down/no-call choice, with
    # probabilities taken from the full window, applied across the relevant
    # evaluation months, then scored under that rule's own real hit
    # definition against the REAL outcomes for those months.
    random.seed(20261128)  # fixed seed, reproducible

    full_up = sum(1 for r in rows if r["call"] == "up")
    full_down = sum(1 for r in rows if r["call"] == "down")
    full_nocall = sum(1 for r in rows if r["call"] is None)
    p_up, p_down, p_nocall = full_up / n_total, full_down / n_total, full_nocall / n_total
    print(f"Composite's own call-frequency split over the full {n_total}-month window: up={full_up} ({p_up*100:.1f}%), down={full_down} ({p_down*100:.1f}%), no-call={full_nocall} ({p_nocall*100:.1f}%)")

    def monte_carlo_r1_style(eval_rows, draws=10000):
        """eval_rows: months with a resolvable actualDirection (up/down/flat).
        Each draw: synthetic caller independently draws up/down/no-call per
        month (full-window frequencies); scored under R1's own rule (no-call
        excluded from the denominator; a flat REAL outcome always misses,
        same structural penalty the real composite faces)."""
        rates = []
        for _ in range(draws):
            hits = scored = 0
            for r in eval_rows:
                drawn = random.choices(["up", "down", None], weights=[p_up, p_down, p_nocall], k=1)[0]
                if drawn is None:
                    continue
                scored += 1
                if drawn == r["actualDirection"]:
                    hits += 1
            rates.append(hits / scored * 100 if scored else 0.0)
        rates.sort()
        return sum(rates) / draws, rates[int(0.025 * draws)], rates[int(0.975 * draws)]

    def monte_carlo_r2_style(eval_rows, draws=10000):
        """eval_rows: months with |delta| > 0.10 (R2's own eligibility),
        regardless of whether the REAL composite happened to call that
        month. Scored direction-only against sign(delta)."""
        rates = []
        for _ in range(draws):
            hits = scored = 0
            for r in eval_rows:
                drawn = random.choices(["up", "down", None], weights=[p_up, p_down, p_nocall], k=1)[0]
                if drawn is None:
                    continue
                scored += 1
                if sign(1 if drawn == "up" else -1) == sign(r["delta"]):
                    hits += 1
            rates.append(hits / scored * 100 if scored else 0.0)
        rates.sort()
        return sum(rates) / draws, rates[int(0.025 * draws)], rates[int(0.975 * draws)]

    r2_eligible_all = [r for r in rows if r["delta"] is not None and abs(r["delta"]) > DELTA_FLOOR]

    mc1_mean, mc1_lo, mc1_hi = monte_carlo_r1_style(resolvable)
    print(f"Random baseline (R1-style, 10,000 draws, full call-freq split, scored on all {n_resolvable} resolvable months): mean={mc1_mean:.1f}%, 95% band [{mc1_lo:.1f}%, {mc1_hi:.1f}%]")

    mc2_mean, mc2_lo, mc2_hi = monte_carlo_r2_style(r2_eligible_all)
    print(f"Random baseline (R2-style, 10,000 draws, full call-freq split, scored on all {len(r2_eligible_all)} |delta|>0.10 months): mean={mc2_mean:.1f}%, 95% band [{mc2_lo:.1f}%, {mc2_hi:.1f}%]")
    print()

    print("=== 0f: plain verdict ===")
    print(f"R1 (today's scoring):           {r1_rate:.1f}% vs always-flat {r1_flat/r1_n*100:.1f}% / always-up {r1_up/r1_n*100:.1f}% / random {mc1_lo:.1f}-{mc1_hi:.1f}%")
    print(f"R2 (direction only, |d|>0.10):  {r2_rate:.1f}% vs base rate {r2_up_rate:.1f}% / random {mc2_lo:.1f}-{mc2_hi:.1f}%")
    print(f"R3 (R1, flat dropped):          {r3_rate:.1f}%")
    print(f"R4 (Spearman IC, HAC t-stat):   rho={rho:.4f}, t={t_stat:.3f}")


if __name__ == "__main__":
    main()
