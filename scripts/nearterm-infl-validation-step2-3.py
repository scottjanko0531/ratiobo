#!/usr/bin/env python3
"""
Near-Term Inflation Signal Validation, Steps 2 (real-time alignment) and 3
(growth-half audit) -- docs/specs/nearterm-inflation-signal-validation-
decisions.md JC-2. Reads the fixtured panels nearterm-signal-backtest's
step2_nearTermInflationRealTimeLongWindow / step3_nearTermGrowthLongWindow
exports produce, scores them, and runs the block bootstrap / confidence-
bucket analysis. Pure, offline, report-only.

Usage: python3 scripts/nearterm-infl-validation-step2-3.py \
         <phase0 fixture> <step2 fixture> <step3 fixture>
"""
import sys, json, math, random

DELTA_FLOOR_INFL = 0.10
DELTA_FLOOR_GROWTH = 0.10  # same numeric threshold, applied to the GDP target per instruction
GROWTH_MIN_GAP = 0.80  # the real constant from nearterm-signal-backtest, confirmed, not guessed
HAC_MAXLAG_INFL = 2  # 3-month horizon - 1
HAC_MAXLAG_GROWTH = 0  # 1-quarter horizon - 1 = 0 (non-overlapping, matches this tool's own existing note)
BLOCK_SIZE = 3
N_BOOT = 10000
N_MC = 10000


def sign(x):
    if x is None:
        return None
    return 1 if x > 0 else (-1 if x < 0 else 0)


def rank_transform(values):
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


def spearman_ic(rows, max_lag):
    sample = [r for r in rows if r["score"] is not None and r["delta"] is not None]
    if len(sample) < 5:
        return None, None, len(sample)
    scores = [r["score"] for r in sample]
    deltas = [r["delta"] for r in sample]
    rs, rd = rank_transform(scores), rank_transform(deltas)
    rho = pearson(rs, rd)
    n = len(rs)
    xbar, ybar = sum(rs) / n, sum(rd) / n
    xdm = [x - xbar for x in rs]
    ydm = [y - ybar for y in rd]
    sxx = sum(x ** 2 for x in xdm)
    sxy = sum(xdm[i] * ydm[i] for i in range(n))
    if sxx == 0:
        return rho, None, n
    b_hat = sxy / sxx
    a_hat = ybar - b_hat * xbar
    resid = [rd[i] - (a_hat + b_hat * rs[i]) for i in range(n)]
    u = [xdm[i] * resid[i] for i in range(n)]
    gamma0 = sum(ui ** 2 for ui in u) / n
    meat = gamma0
    for k in range(1, max_lag + 1):
        w = 1 - k / (max_lag + 1)
        gamma_k = sum(u[t] * u[t - k] for t in range(k, n)) / n
        meat += 2 * w * gamma_k
    var_b = n * meat / (sxx ** 2)
    if var_b <= 0:
        return rho, None, n
    se = math.sqrt(var_b)
    t = b_hat / se
    return rho, t, n


def r2_sample(rows, floor):
    return [r for r in rows if r["call"] is not None and r["delta"] is not None and abs(r["delta"]) > floor]


def r2_rate(sample):
    if not sample:
        return None, 0
    hits = sum(1 for r in sample if sign(1 if r["call"] == "up" else -1) == sign(r["delta"]))
    return hits / len(sample) * 100, len(sample)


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


def block_bootstrap_diff(paired, block_size, n_boot, seed):
    """paired: list of (composite_hit in {0,1}, baseline_hit in [0,1]) tuples,
    in original chronological order. Resamples in consecutive blocks of
    `block_size` (overlapping blocks, standard moving-block bootstrap),
    with replacement, reconstructing a series of the same total length."""
    rng = random.Random(seed)
    n = len(paired)
    n_blocks_needed = math.ceil(n / block_size)
    max_start = n - block_size
    diffs = []
    for _ in range(n_boot):
        resampled = []
        for _ in range(n_blocks_needed):
            start = rng.randint(0, max_start)
            resampled.extend(paired[start:start + block_size])
        resampled = resampled[:n]
        comp_mean = sum(c for c, _ in resampled) / n
        base_mean = sum(b for _, b in resampled) / n
        diffs.append((comp_mean - base_mean) * 100)
    diffs.sort()
    return {
        "mean": sum(diffs) / n_boot,
        "ci_low": diffs[int(0.025 * n_boot)],
        "ci_high": diffs[int(0.975 * n_boot)],
        "excludes_zero": diffs[int(0.025 * n_boot)] > 0 or diffs[int(0.975 * n_boot)] < 0,
    }


def confidence_buckets(rows, metric_fn, hac_maxlag):
    """metric_fn(bucket_rows) -> (n, accuracy_pct_or_None, ci_or_None).
    Also computes bucket-restricted Spearman IC."""
    bins = [("<60", 0, 60), ("60-70", 60, 70), ("70-80", 70, 80), ("80-90", 80, 90), ("90+", 90, 101)]
    out = []
    for label, lo, hi in bins:
        bucket_rows = [r for r in rows if r["confidence"] is not None and lo <= r["confidence"] < hi]
        n_r2, acc, ci = metric_fn(bucket_rows)
        rho, t, n_ic = spearman_ic(bucket_rows, hac_maxlag)
        out.append({"bucket": label, "n_r2": n_r2, "accuracy": acc, "ci": ci, "n_ic": n_ic, "rho": rho, "t": t})
    return out


def r2_metric_infl(bucket_rows):
    s = r2_sample(bucket_rows, DELTA_FLOOR_INFL)
    rate, n = r2_rate(s)
    hits = sum(1 for r in s if sign(1 if r["call"] == "up" else -1) == sign(r["delta"])) if s else 0
    return n, rate, (wilson_ci(hits, n) if n else None)


def r2_metric_growth(bucket_rows):
    s = r2_sample(bucket_rows, DELTA_FLOOR_GROWTH)
    rate, n = r2_rate(s)
    hits = sum(1 for r in s if sign(1 if r["call"] == "up" else -1) == sign(r["delta"])) if s else 0
    return n, rate, (wilson_ci(hits, n) if n else None)


def print_bucket_table(buckets):
    for b in buckets:
        rho_s = f"{b['rho']:.3f}" if b["rho"] is not None else "n/a"
        t_s = f"{b['t']:.2f}" if b["t"] is not None else "n/a"
        acc_s = f"{b['accuracy']:.1f}%" if b["accuracy"] is not None else "n/a"
        print(f"  {b['bucket']:>6}: n(R2)={b['n_r2']:>3}  R2 acc={acc_s:>7}  CI={b['ci']}   n(IC)={b['n_ic']:>3}  IC={rho_s:>7}  t={t_s}")


def main():
    phase0_path, step2_path, step3_path = sys.argv[1], sys.argv[2], sys.argv[3]
    phase0 = json.load(open(phase0_path))["results"]
    step2 = json.load(open(step2_path))["results"]
    step3 = json.load(open(step3_path))

    print("################ STEP 2: real-time alignment (inflation) ################\n")

    # ---- R2 old vs new ----
    s0 = r2_sample(phase0, DELTA_FLOOR_INFL)
    s2 = r2_sample(step2, DELTA_FLOOR_INFL)
    rate0, n0 = r2_rate(s0)
    rate2, n2 = r2_rate(s2)
    hits0 = sum(1 for r in s0 if sign(1 if r["call"] == "up" else -1) == sign(r["delta"]))
    hits2 = sum(1 for r in s2 if sign(1 if r["call"] == "up" else -1) == sign(r["delta"]))
    print("R2 (direction-only, |delta|>0.10):")
    print(f"  no-lag (Phase 0):  n={n0}, hits={hits0}, rate={rate0:.1f}%, CI={wilson_ci(hits0, n0)}")
    print(f"  lag-applied:       n={n2}, hits={hits2}, rate={rate2:.1f}%, CI={wilson_ci(hits2, n2)}")
    print()

    # ---- R4 old vs new ----
    rho0, t0, nic0 = spearman_ic(phase0, HAC_MAXLAG_INFL)
    rho2, t2, nic2 = spearman_ic(step2, HAC_MAXLAG_INFL)
    print("R4 (Spearman IC, HAC t-stat):")
    print(f"  no-lag (Phase 0):  n={nic0}, rho={rho0:.4f}, t={t0:.3f}")
    print(f"  lag-applied:       n={nic2}, rho={rho2:.4f}, t={t2:.3f}")
    print()

    # ---- Block bootstrap on lag-applied R2 diff vs baselines ----
    print("Block bootstrap (block=3mo, 10,000 draws) on lag-applied R2 accuracy MINUS each baseline:")
    by_date2 = {r["issueDate"]: r for r in step2}
    # majority-class base-rate baseline
    up_rate = sum(1 for r in s2 if r["delta"] > 0) / len(s2)
    majority_pred = "up" if up_rate > 0.5 else "down"
    majority_rate_pct = max(up_rate, 1 - up_rate) * 100
    print(f"  base rate of up-moves in lag-applied R2 sample: {up_rate*100:.1f}%  (majority-class baseline = always-{majority_pred}, {majority_rate_pct:.1f}%)")

    # persistence: sign(delta[i-3]) predicts sign(delta[i]), restricted to s2's own eligible rows
    by_date_all2 = {r["issueDate"]: r for r in step2}
    dates_sorted = sorted(by_date_all2.keys())
    idx = {d: i for i, d in enumerate(dates_sorted)}

    def month_minus(d, n):
        y, m, _ = d.split("-")
        y, m = int(y), int(m) - n
        while m <= 0:
            m += 12; y -= 1
        return f"{y}-{m:02d}-01"

    paired_composite_vs_majority = []
    paired_composite_vs_persistence = []
    paired_composite_vs_random = []
    full_up = sum(1 for r in step2 if r["call"] == "up")
    full_down = sum(1 for r in step2 if r["call"] == "down")
    full_nocall = sum(1 for r in step2 if r["call"] is None)
    n_total2 = len(step2)
    p_up, p_down = full_up / n_total2, full_down / n_total2
    for r in s2:
        comp_hit = 1 if sign(1 if r["call"] == "up" else -1) == sign(r["delta"]) else 0
        maj_hit = 1 if sign(1 if majority_pred == "up" else -1) == sign(r["delta"]) else 0
        paired_composite_vs_majority.append((comp_hit, maj_hit))
        prev_date = month_minus(r["issueDate"], 3)
        prev_row = by_date_all2.get(prev_date)
        if prev_row is not None and prev_row["delta"] is not None:
            persist_hit = 1 if sign(prev_row["delta"]) == sign(r["delta"]) else 0
        else:
            persist_hit = 0.5  # no information -> coin-flip expectation, conservative neutral fill
        paired_composite_vs_persistence.append((comp_hit, persist_hit))
        # random: expected hit probability per month = P(draw agrees with sign(delta)), conditional on a non-null draw
        p_draw_up_given_called = p_up / (p_up + p_down)
        exp_hit = p_draw_up_given_called if r["delta"] > 0 else (1 - p_draw_up_given_called)
        paired_composite_vs_random.append((comp_hit, exp_hit))

    for name, paired in [
        ("majority-class base rate", paired_composite_vs_majority),
        ("persistence", paired_composite_vs_persistence),
        ("random (call-freq matched, expected value)", paired_composite_vs_random),
    ]:
        res = block_bootstrap_diff(paired, BLOCK_SIZE, N_BOOT, seed=hash(name) % (2**31))
        print(f"  vs {name}: diff mean={res['mean']:.1f}pp, 95% CI [{res['ci_low']:.1f}, {res['ci_high']:.1f}]pp, excludes 0: {res['excludes_zero']}")
    print()

    # ---- Confidence buckets, 4 cuts ----
    print("Confidence buckets (R2 accuracy + bucket-restricted IC), 4 cuts:")
    print("\n-- R2/R4, no-lag (Phase 0 composite) --")
    print_bucket_table(confidence_buckets(phase0, r2_metric_infl, HAC_MAXLAG_INFL))
    print("\n-- R2/R4, lag-applied --")
    print_bucket_table(confidence_buckets(step2, r2_metric_infl, HAC_MAXLAG_INFL))

    print("\n\n################ STEP 3: growth-half audit ################\n")
    no_lag_g = step3["noLagResults"]
    lag_g = step3["realTimeLagResults"]

    resolvable_g_nolag = [r for r in no_lag_g if r["actualDirection"] is not None]
    resolvable_g_lag = [r for r in lag_g if r["actualDirection"] is not None]
    for label, arr in [("no-lag", resolvable_g_nolag), ("lag-applied", resolvable_g_lag)]:
        n = len(arr)
        flat = sum(1 for r in arr if r["actualDirection"] == "flat")
        up = sum(1 for r in arr if r["actualDirection"] == "up")
        down = sum(1 for r in arr if r["actualDirection"] == "down")
        print(f"Outcome decomposition ({label}, GROWTH_MIN_GAP={GROWTH_MIN_GAP}pp band): n={n}, up={up} ({up/n*100:.1f}%), down={down} ({down/n*100:.1f}%), flat={flat} ({flat/n*100:.1f}%)")
    print()

    for label, arr in [("no-lag", no_lag_g), ("lag-applied", lag_g)]:
        r1_sample_g = [r for r in arr if r["call"] is not None and r["actualDirection"] is not None]
        r1_hits = sum(1 for r in r1_sample_g if r["call"] == r["actualDirection"])
        r1_n = len(r1_sample_g)
        r1_rate = r1_hits / r1_n * 100 if r1_n else None
        r3_sample_g = [r for r in r1_sample_g if r["actualDirection"] != "flat"]
        r3_hits = sum(1 for r in r3_sample_g if r["call"] == r["actualDirection"])
        r3_n = len(r3_sample_g)
        r3_rate = r3_hits / r3_n * 100 if r3_n else None
        s_g = r2_sample(arr, DELTA_FLOOR_GROWTH)
        r2_rate_g, r2_n_g = r2_rate(s_g)
        rho_g, t_g, nic_g = spearman_ic(arr, HAC_MAXLAG_GROWTH)
        print(f"-- {label} --")
        print(f"  R1: n={r1_n}, hits={r1_hits}, rate={r1_rate:.1f}% CI={wilson_ci(r1_hits, r1_n)}")
        print(f"  R2: n={r2_n_g}, rate={r2_rate_g:.1f}% CI={wilson_ci(sum(1 for r in s_g if sign(1 if r['call']=='up' else -1)==sign(r['delta'])), r2_n_g)}")
        print(f"  R3: n={r3_n}, hits={r3_hits}, rate={r3_rate:.1f}% CI={wilson_ci(r3_hits, r3_n)}" if r3_n else "  R3: n=0")
        print(f"  R4: n={nic_g}, rho={rho_g:.4f}, t={t_g if t_g is None else round(t_g,3)}")
        always_up = sum(1 for r in r1_sample_g if r["actualDirection"] == "up") / r1_n * 100 if r1_n else None
        always_down = sum(1 for r in r1_sample_g if r["actualDirection"] == "down") / r1_n * 100 if r1_n else None
        always_flat = sum(1 for r in r1_sample_g if r["actualDirection"] == "flat") / r1_n * 100 if r1_n else None
        print(f"  baselines (R1-style, same n={r1_n}): always-flat={always_flat:.1f}%, always-up={always_up:.1f}%, always-down={always_down:.1f}%")
        up_rate_g = sum(1 for r in s_g if r["delta"] > 0) / len(s_g) * 100 if s_g else None
        print(f"  R2 base rate of up-moves: {up_rate_g:.1f}%" if up_rate_g is not None else "  R2 base rate: n/a")
        # persistence (1-quarter-ahead -> previous row in the quarterly array)
        persist_hits = persist_n = 0
        for i in range(1, len(arr)):
            prev, cur = arr[i - 1], arr[i]
            if prev["delta"] is not None and cur["delta"] is not None and abs(cur["delta"]) > DELTA_FLOOR_GROWTH:
                persist_n += 1
                if sign(prev["delta"]) == sign(cur["delta"]):
                    persist_hits += 1
        if persist_n:
            print(f"  persistence (prior quarter's delta sign): n={persist_n}, rate={persist_hits/persist_n*100:.1f}% CI={wilson_ci(persist_hits, persist_n)}")
        print()

    print("Confidence buckets (growth), 4 cuts:")
    print("\n-- R2/R4, no-lag --")
    print_bucket_table(confidence_buckets(no_lag_g, r2_metric_growth, HAC_MAXLAG_GROWTH))
    print("\n-- R2/R4, lag-applied --")
    print_bucket_table(confidence_buckets(lag_g, r2_metric_growth, HAC_MAXLAG_GROWTH))


if __name__ == "__main__":
    main()
