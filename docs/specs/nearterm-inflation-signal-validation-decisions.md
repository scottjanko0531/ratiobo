# Near-Term Inflation Signal Validation — Decisions Log

Tracks every **D-n** decision from `nearterm-inflation-signal-validation.md` §6, plus judgment calls made while building (**JC-n**). Newest entries at the bottom of each section.

## D-n decisions

| # | Decision | Status | Resolution |
|---|---|---|---|
| D-1 | Official scoring rule for the near-term inflation signal | **Resolved (2026-11-28)** | R2 (direction-only, \|Δ\| > 0.10pp) + R4 (rank IC, HAC) are the official scoring rules going forward. R1 is reported for continuity only, labeled "dead band built for structural crossover; not appropriate for 3-month horizon." Full Phase 0 numbers: `nearterm-inflation-signal-validation-report.md` §Phase 0. |
| D-2 | What to do with the live inflation half | Open (end of Phase 3) | Proposed: shadow lane (b) if a candidate is eligible; otherwise (c). |
| D-3 | Switch live after shadow | Open (end of Phase 4, only if D-2 = b) | Scott decides on the shadow evidence. |

## Judgment calls

### JC-1 (pre-registered before computing 0c-0f): scoring-rule definitions, data source, and a release-lag caveat

**Data source**: `nearterm-signal-backtest` extended (additive only — new `delta` field per row, new `phase0_nearTermInflationLongWindow` top-level export) to expose its own existing `inflResultsCurrent` array (318 monthly rows, 2000-01 to 2026-06, `NEARTERM_I`/PPIACO, the live composite) raw. Fixtured at `tests/fixtures/nearterm-infl-validation/phase0-nearterm-inflation-longwindow.json`. No signal definitions re-derived — same `Sig[]`, `scoreGroup`, `callFor`, `cpiFastByDate`/`cpiYoyMap` this tool already uses for every other reported number.

**R1-R4, exactly as specified**, computed from this one array, no re-fetching:
- R1: existing rule, `call != null && actualDirection != null`, hit = `call === actualDirection`.
- R2: `call != null && delta != null && |delta| > 0.10`, hit = `sign(call) === sign(delta)` (call is never "flat" — `callFor` only returns up/down/null).
- R3: R1's sample further restricted to `actualDirection != "flat"`.
- R4: Spearman rank correlation (rank-transform both `score` and `delta`, Pearson correlation of the ranks = rho) between the raw continuous pre-threshold `score` and `delta`, over every row where both are non-null (not gated by whether a call fired). Significance via a Newey-West HAC-corrected t-statistic on the slope of a simple OLS regression of rank(delta) on rank(score) — standard practice for testing a rank-IC's significance under autocorrelated (overlapping-window) data — Bartlett kernel, lag = horizon − 1 = 2 (3-month horizon).

**Baselines (0e)**, all computed from the same array: "always flat/up/down" (R1-style, same n=227 sample as the live composite's own R1 calls); base rate of up-moves (R2's own filtered sample); persistence (predict sign of the NEXT 3-month Δ = sign of the LAST realized 3-month Δ, i.e. `sign(rows[i].delta)` predicts `sign(rows[i+3].delta)` — same `delta` construction, just time-shifted, no new methodology); random (Monte Carlo, 10,000 draws, call-frequency-matched to the live composite's own empirical up/down/no-call split, scored under both R1's and R2's own frameworks separately, 95% band from the 2.5th/97.5th percentile of simulated hit rates).

**Release-lag caveat, logged per the standing rule, NOT fixed in Phase 0**: `nearterm-signal-backtest`'s existing methodology (and therefore every number in this phase, since it's built on the SAME `inflResultsCurrent` rows per 0b's "reproduce exactly" requirement) uses FRED's reference-month dating (e.g. "2000-01-01" = January 2000's CPI reading) directly as the issue date, with no explicit publication-lag offset — not the spec's own recommended +15-day CPI/PPI convention. In practice this is a look-ahead of several weeks (CPI/PPI for a given month aren't published until roughly the middle of the FOLLOWING month). This is a pre-existing property of the tool being audited, not something Phase 0 was asked to fix (0b explicitly asks to reproduce the existing number, and 0d asks to re-score the SAME historical calls) — flagged here rather than silently carried forward or silently corrected. Worth a real fix in Phase 1's own pre-registration if Scott wants the out-of-sample methodology (1g) to be genuinely real-time-honest; not attempted in this phase.

### JC-2 (pre-registered before computing Step 2/Step 3 results): real-time alignment method and growth-side audit scope

**Release-date source per signal, decided and logged per-series (not silently defaulted to the fixed lag everywhere):**

| Signal | Composite half | Method |
|---|---|---|
| CPI Momentum | Inflation | **Real calendar** — FRED/ALFRED `output_type=4` ("initial release only"), `CPIAUCSL`. Spot-checked against BLS's own public release schedule before trusting it: ALFRED says Oct-2026 CPI's `realtime_start` is 2026-11-10; BLS's own schedule page says "October 2026 → Nov. 10, 2026" — exact match. |
| PPI Trend | Inflation | **Real calendar** — ALFRED `output_type=4`, `PPIACO` (PPIACO publishes in the same monthly BLS PPI release PPIFIS does, so the same release calendar applies to both; confirmed PPIACO's own Oct-2026 `realtime_start` is 2026-11-13, 3 days after CPI, consistent with the real-world CPI-then-PPI release order). |
| WTI 3M, Copper 3M, Dollar 3M | Inflation | Fixed lag, **+1 day** (market-quoted series — no meaningful "release date," next-business-day availability is the real constraint, per Scott's own prescribed bucket). |
| Short-Run Infl Expectations (UMich 1yr) | Inflation | Fixed lag, **+15 days** — this signal is read from the DB-sourced `consumer_expectations` table (a scraped survey result), not a FRED series our pipeline fetches directly, so an ALFRED lookup isn't directly applicable; no other real calendar was pursued for it. Logged as the explicit fallback bucket Scott named, not a silent default. |
| GDPNow | Growth | **No added lag** — not one of the two prescribed buckets, decided on its own merits: `GDPNOW` is Atlanta Fed's continuously-updated nowcast, recalculated intraday as new inputs arrive, not a scheduled release with a publication lag of its own. Lagging it further would misrepresent what it is, not make the backtest more conservative. |
| Payrolls (3M Avg), Unemployment Trend, Retail Sales, Jobless Claims | Growth | **Real calendar** — ALFRED `output_type=4` for `PAYEMS`, `UNRATE`, `RSAFS`, `ICSA` respectively. Not named in either of Scott's two prescribed buckets; extended the same real-calendar-where-gettable discipline to them since all four are FRED series with normal ALFRED vintage coverage, same mechanism already validated for CPI/PPI. |
| HY Spread | Growth | Fixed lag, **+1 day** — daily market-derived credit-spread index, same treatment as the inflation half's market series. |
| Liquidity (US Total Liquidity Composite) | Growth | Fixed lag, **+7 days** — RatioBo's own derived metric built from the Fed's weekly H.4.1 balance-sheet release; no practical real calendar exists for an in-house composite, so a 7-day fixed lag approximates the Fed's own weekly release cadence. A genuine judgment call, logged as such rather than silently bucketed with the market series' +1 day.

**Mechanism**: a new `NEARTERM_I_REALTIME`/`NEARTERM_G_REALTIME` `Sig[]` pair in `nearterm-signal-backtest`, byte-identical in weight/vote to the live `NEARTERM_I`/`NEARTERM_G` — only each signal's `get` function is swapped for a real-time-honest version (`pp3mRealTime`/`yoyAtRealTime`/`payrolls3mAvgRealTime`/etc., all using `realTimeAsOf` against the series' own ALFRED release map; the two fixed-lag buckets just shift the query date back before calling the EXISTING unlagged function). The original `NEARTERM_I`/`NEARTERM_G` arrays feeding every Phase 0 number are untouched.

**Vintage-value scope, deliberately limited**: this only fixes the TIMING of when a value becomes usable — it still uses `fredSeries`'s current (most-revised) VALUES once that timing gate opens, not the specific first-published value. The spec treats "first-release vintage, as a robustness check" as a SEPARATE concern (§2 rule 3's second bullet) from real-time lag (its first bullet) — conflating the two here would make it impossible to tell whether a result difference came from timing or from revision-value differences. Vintage-value robustness, if wanted, is Phase 1's own check, not built here.

**Scope for Step 3 (growth-half audit)**: R2's move threshold is 0.10pp on GDP YoY (same numeric threshold as inflation's R2, applied to the growth target, per Scott's instruction), scored on `runGrowth`'s existing quarterly-issue/1-quarter-ahead design (unchanged — Scott's instruction confirms GDP stays quarterly, not re-gridded to monthly). The dead-band-share finding uses the real `GROWTH_MIN_GAP` constant already in this file (confirmed: `0.80`, not guessed or re-derived) as the growth-side equivalent of Phase 0's 75.7%-flat finding.

**Bootstrap baselines, as constructed** (block bootstrap, block size = 3 months, on the DIFFERENCE between lag-applied R2 accuracy and each named baseline): "base rate" is read as the majority-class constant guesser (whichever of up/down is more frequent in the R2-eligible sample) rather than the literal up-rate number, since a baseline needs a definite per-month prediction to pair against the composite's own per-month hit for a valid block-bootstrap difference — the up-rate itself is still reported as its own number, same as Phase 0. "Persistence" and "random" (held at the random model's per-month EXPECTED hit probability, not a fresh random draw per bootstrap iteration, to avoid compounding two independent sources of randomness) are both constructed the same paired, per-month way.
