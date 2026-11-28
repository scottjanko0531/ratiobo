# Growth & Inflation Indicator Gaps — Decisions Log

Append-as-you-go record of judgment calls, data-source choices, and
findings for `docs/specs/growth-inflation-indicator-gaps.md`. Separate
from `debt-metrics-integrity-decisions.md` per the spec's own
instruction. Rules 1-9 carry over from the debt-metrics specs; rules
10-12 are new (one gap rule via `_shared/yoyMath.ts`; status semantics
must match the indicator type; three forward-signal mirrors must stay
in sync for any score change).

## Phase 0 (2026-11-19) — verify sources, no behavior changes

Note on timing: the coordinator's original Phase 0 kickoff for this
spec did not land in-session; this phase restarted from a cold read of
the spec file once that was discovered. Logged here for continuity,
not as an excuse for pace — see the live status update given mid-phase.

### Task 1 — FRED series verification (19 distinct new series + 1 already-live)

Method: `fred.stlouisfed.org`'s own series pages, fetched via `WebFetch`
(the harness's fetch tool) rather than raw `curl` — confirmed via direct
testing that `curl`/`fredgraph.csv` gets reset (HTTP/2 INTERNAL_ERROR)
against this specific host from this sandbox, while `WebFetch` reaches
the same pages cleanly. No local `FRED_API_KEY` was available (not in
`.env.local`, not in the shell environment), so this is page-level
confirmation (title/units/frequency/seasonal adjustment/most-recent
observation), not the `/fred/series` API's full metadata — logged as a
gap, not papered over. Release lag figures below are the well-
established general cadence for each release (e.g. "durable goods
orders release ~4 weeks after month-end"), not something visible on
the FRED series page itself — flagged per series.

| # | Indicator | FRED ID | Confirmed? | Title (as published) | Units | Freq | SA | Latest obs | Release lag (known pattern, not page-confirmed) | Oct 2025 gap |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Core capex orders | `NEWORDER` | ✅ valid | Manufacturers' New Orders: Nondefense Capital Goods Excl. Aircraft | $M | M | Yes | Sep 2026 | ~4 wks (Durable Goods report) | Presumed yes (BLS/Census monthly) — not independently re-confirmed on the page (default view doesn't show Oct 2025); rely on rule 10's gap-fill |
| 2 | Real retail sales YoY | `RRSFS` | ✅ valid | Advance Real Retail and Food Services Sales | $M, 1982-84 CPI-adj | M | Yes | Oct 2026 (upd. Nov 17) | ~2-3 wks | Same as above |
| 3 | Core PCE | `PCEPILFE` | ✅ valid | PCE Excl. Food and Energy (chain-type price index) | Index 2017=100 | M | Yes | Sep 2026 | ~1 month (Personal Income & Outlays) | Same as above |
| 4 | Supercore CPI | `CUSR0000SASL2RS` | ✅ valid | CPI: Services Less Rent of Shelter | Index Dec1982=100 | M | Yes | Oct 2026 (upd. Nov 10) | ~2 wks (CPI release) | Same as above |
| 5 | 5y5y forward inflation | `T5YIFR` | ✅ valid | 5-Year, 5-Year Forward Inflation Expectation Rate | % | D | No | Nov 18, 2026 | Same-day (market-derived) | N/A (daily market series, not BLS) |
| 6 | Job openings | `JTSJOL` | ✅ valid | Job Openings: Total Nonfarm | Thousands | M | Yes | Sep 2026 (upd. Nov 3) | ~5-6 wks (JOLTS, longest lag of any series here) | Presumed yes, not re-confirmed |
| 7 | Unemployed (denominator) | `UNEMPLOY` | ✅ valid | Unemployment Level | Thousands | M | Yes | Oct 2026 (upd. Nov 6) | ~1 wk (Employment Situation) | Presumed yes, not re-confirmed |
| 8 | Case-Shiller national | `CSUSHPINSA` | ✅ valid, **rename noted** | **"S&P Cotality U.S. National Home Price Index"** (was CoreLogic) | Index Jan2000=100 | M | No | Aug 2026 (upd. Oct 27) | ~2 months (longest lag besides JOLTS) | N/A (not BLS) |
| 9 | Labor force participation | `CIVPART` | ✅ valid | Labor Force Participation Rate | % | M | Yes | Oct 2026 | ~1 wk | Presumed yes |
| 10 | Labor force level | `CLF16OV` | ✅ valid | Civilian Labor Force Level | Thousands | M | Yes | Oct 2026 (upd. Nov 6) | ~1 wk | Presumed yes |
| 11 | Productivity | `OPHNFB` | ✅ valid | Nonfarm Business Sector: Labor Productivity | Index 2017=100 | Q | Yes | Q3 2026 | ~5-6 wks after quarter-end | N/A (quarterly, BLS Productivity release) |
| 12 | Real nonres. investment | `PNFIC1` | ✅ valid | Real Private Nonresidential Fixed Investment | $B chained 2017, SAAR | Q | Yes | Q3 2026 (upd. Oct 29) | ~1 month (GDP release) | N/A |
| 13 | Real PCE | `PCEC96` | ✅ valid | Real Personal Consumption Expenditures | $B chained 2017, SAAR | M | Yes | Sep 2026 (upd. Oct 29) | ~1 month | Presumed yes |
| 14 | Unemployment rate | `UNRATE` | ✅ valid, **already live** in RatioBo — not new | Unemployment Rate | % | M | Yes | Oct 2026 (upd. Nov 6) | ~1 wk | Presumed yes |
| 15 | NAIRU | `NROU` | ✅ valid, **unusual series shape** | Noncyclical Rate of Unemployment | % | Q | No | **Q4 2036** (4.164%, upd. Feb 27 2026) | Updates ~annually (CBO outlook, Jan/Feb) | N/A — this is CBO's own ~10-year-forward PROJECTION, not a lagging "today" series; the far-future "latest obs" is correct, not a scrape error |
| 16 | Employment Cost Index | `ECIALLCIV` | ✅ valid | Employment Cost Index: Total Compensation, All Civilian | Index Dec2005=100 | Q | Yes | Q3 2026 (upd. Oct 30) | ~1 month after quarter-end | Presumed yes |
| 17 | Import prices | `IR` | ✅ valid, confirmed correct series | Import Price Index (End Use): All Commodities | Index 2000=100 | M | No | Oct 2026 | ~2 wks | Presumed yes |
| 18 | Shelter CPI | `CUSR0000SAH1` | ✅ valid | CPI: Shelter | Index 1982-84=100 | M | Yes | Oct 2026 | ~2 wks | Presumed yes |
| 19 | Sticky-price core CPI | `CORESTICKM159SFRBATL` | ✅ valid | Sticky Price CPI less Food and Energy | % chg YoY | M | Yes | Oct 2026 | ~2 wks (derived from CPI release) | Presumed yes |
| 20 | Atlanta Fed Wage Tracker | `FRBATLWGT3MMAUMHWGO` | ✅ **found on FRED** (spec said "check FRED first") | 3-Month MA of Unweighted Median Hourly Wage Growth: Overall | % chg YoY | M | **No** | Sep 2026 | ~1 month (Atlanta Fed's own schedule) | N/A (not BLS/CPI-based; derived from CPS microdata) |

**No wrong/discontinued IDs found among the spec's own proposed series.**
All 19 new IDs resolved exactly as the spec listed them; no replacement
needed. One naming change worth flagging (CSUSHPINSA's provider
rebrand CoreLogic→Cotality, same ID, same series) and one shape
clarification (NROU is a projection series, not a lagging one).

**Atlanta Fed Wage Tracker resolved differently than the spec
anticipated**: it IS on FRED (confirmed via web search — FRED hosts 67
variants of this series across percentile/demographic cuts), so
`FRBATLWGT3MMAUMHWGO` (3-month MA, unweighted median, overall) is the
right "headline" pick for a generic coincident-inflation signal.
**This means Phase 2c (Atlanta Fed as a new ingest function) is not
needed at all** — it's an ordinary Phase 1 FRED addition like every
other Tier B series.

### Task 2 — ISM Prices Paid

Neither `scrape-ism` nor `scrape-ism-services` currently parses a
Prices index at all (read both functions in full — confirmed: only
`new_orders`, and for services also `business_activity`, are
extracted from the article body via `parseReportExtras`/
`extractIndexValue`).

**Confirmed feasible, same pattern as New Orders.** Fetched the actual
live press releases (via `WebFetch`, since these are also non-trivial
to reach with raw `curl`'s header/UA fingerprint on this host):
- Manufacturing (Oct 2026 report): "MANUFACTURING INDEX SUMMARIES" lists
  11 sub-indices in order; **Prices Index is 8th** (75.2%), same
  `"<label> Index" ... "X.X percent"` shape as New Orders.
- Services (Oct 2026 report): "SERVICES INDEX SUMMARIES" lists 11
  sub-indices; **Prices Index is 7th** (73.0%), same shape as Business
  Activity/New Orders.

Extending `parseReportExtras`/`extractIndexValue` with a `"Prices
Index"` label lookup (Phase 2a) is a direct, low-risk extension of
existing, already-proven parsing code — no new scraping technique
needed.

**History depth — shallow, and services is stale:**
| Table | Rows | Range |
|---|---|---|
| `ism_history` (Manufacturing) | 11 | 2025-12 to 2026-10 |
| `ism_services_history` | **8** | 2025-12 to **2026-07** |

Services is 3 months behind manufacturing right now (today is
2026-11-19; an Oct 2026 Services PMI press release already exists
live, confirmed above, but hasn't been scraped in). **Flagging this as
a real, pre-existing staleness gap** — `scrape-ism-services` isn't
being run (or isn't being run with `backfill=true`) as often as
`scrape-ism`. Not a Phase 0 fix (out of scope — no behavior changes
this phase), but worth Scott's attention independent of this spec:
logged here, not silently worked around.

Neither table has anywhere close to the "10 years where available"
depth the spec's Phase 1 backfill target assumes for the FRED
additions — PRNewswire's listing page only surfaces recent releases,
and `backfill=true` mode only re-scrapes whatever's ON that listing
page, not a deep archive. ISM's own sub-indices (including the future
Prices column) will have at most ~11 months of RatioBo-side history
for a long time, regardless of Phase 2 work — worth noting for Phase
4's backtest-window expectations.

### Task 3 — GSCPI

**Reachable — stays Tier A, no demotion needed.** The NY Fed's GSCPI
interactive page itself (`/research/policy/gscpi`) doesn't expose a
visible download link in its static content (it's a JS interactive
tool), but the conventional, stable download URL resolved directly:

```
https://www.newyorkfed.org/medialibrary/research/interactives/gscpi/downloads/gscpi_data.xlsx
```

Confirmed via direct `curl` (this host IS reachable from this sandbox,
unlike FRED): HTTP 200, 252KB file. Format is a legacy OLE2/BIFF
"Composite Document" (old `.xls`-style binary, despite the `.xlsx`
extension in the URL) — parsed successfully with the `xlsx` npm
package (same dependency already used elsewhere in this codebase for
the NY Fed Household Debt Report and SCE data, e.g.
`update-big-cycle-metrics/index.ts`). Sheet name: `"GSCPI Monthly
Data"`, two columns (`Date`, `GSCPI`), 351 rows of real history, most
recent: **Oct 31, 2026 = 1.262** (consistent with the spec's proposed
status band: `>1 danger`, so this would currently read danger/elevated
if live). Confirms Phase 2b's `ingest-gscpi` design (`npm:xlsx` parse,
upsert into a new table, `rb_job_runs` log, 60-day staleness guard) is
directly buildable with no reachability risk.

### Task 4 — Atlanta Fed Wage Tracker

Covered above under Task 1: **on FRED**, under `FRBATLWGT3MMAUMHWGO`.
Phase 2c (separate ingest function) is unnecessary.

### Task 5 — OECD CLI (Tier C evaluation only)

**Reachable, but the "existing SDMX client" doesn't transfer as-is.**
Read the live `fetch-cofer-data` function (pulled from Supabase
directly — its source isn't in this git repo at all, a pre-existing,
separate condition logged here but out of scope to fix). It's a
hand-rolled client against **the IMF's own SDMX 3.0 endpoint**
(`api.imf.org/external/sdmx/3.0/...`), with IMF-specific dataflow IDs
(`IMF.STA/COFER`), dimension keys (`G001.AFXRA.CI_USD+...`), and a
JSON-shape parser (`parseShares`/`parseTotals`) written against IMF's
specific response structure. SDMX is a shared STANDARD, but IMF and
OECD are different hosts with different dataflow/dimension schemas —
this client cannot be pointed at OECD by just swapping the URL.

Tested OECD's own SDMX endpoint directly:
```
https://sdmx.oecd.org/public/rest/data/OECD.SDD.STES,DSD_STES@DF_CLI,...
```
Reachable (not blocked) — a malformed test query returned a real,
structured SDMX error ("Not enough key values in query, expecting 9
got 7"), confirming the `DF_CLI` (Composite Leading Indicators)
dataflow exists under `OECD.SDD.STES` and accepts a country-code key
segment (tried `USA`, not rejected on that basis). Did not fully
resolve the exact 9-dimension key order (a dataflow-structure lookup
attempt 404'd on a guessed path) — per the task's own instruction
("don't build"), stopped once reachability and the general shape were
confirmed rather than chasing the exact query syntax.

**Answer logged: reachable, a US CLI series almost certainly exists,
but building this would need its own OECD-specific client (not a
reuse of the COFER one) and the exact dimension key still needs to be
worked out if this is ever promoted out of Tier C.** Not built, per
instruction.

### Task 6 — Mirrors and backtest harnesses

**Three forward-signal mirrors — confirmed in sync** (read all three
files directly, diffed the weight/vote literals by eye):
`lib/simulatorKeys.js` (`NEARTERM_GROWTH_SIGNALS`/`NEARTERM_INFL_SIGNALS`/
`MEDTERM_GROWTH_SIGNALS`/`MEDTERM_INFL_SIGNALS`), `fetch-macro-data/
index.ts` (`NEARTERM_G`/`NEARTERM_I`/`MEDTERM_G`/`MEDTERM_I`, ~line
2212), and `get-regime-analysis/index.ts` (same names, ~line 604) —
identical weights, identical vote-threshold functions, label-for-label.
Any Phase 4 score change must touch all three (rule 12).

**Four backtest harnesses — what each actually scores:**

| Harness | Scores | Realized outcome | Window |
|---|---|---|---|
| `nearterm-signal-backtest` | The **Near-Term forward-signal composite** (the exact mirrors above) | GDP/CPI direction N periods ahead, same dead-band methodology as growth-axis-backtest | 2025-01 to present (short — most inputs' real history starts there). Two signals DROPPED for the entire window and re-weighted: ISM new_orders (no history before 2025-12, combined wt 0.25) and Tariff Inflation Impact (no historical table at all, wt 0.05). DXY substituted with FRED `DTWEXBGS` (Yahoo DX-Y.NYB unreachable from there) |
| `growth-axis-backtest` | The **Structural fast/slow crossover** (NOT the forward-signal composites — a different model) | Real GDP/CPI YoY, walk-forward MAE/RMSE + directional hit rate vs. a flat-naive anchor | Long window (~2000+), already reports 56%/36.4% strict directional hit rates referenced elsewhere in this codebase |
| `run-backtest` | **Portfolio returns** (CAGR/total return) by regime-driven allocation, annually rebalanced | Not a forecast-accuracy tool at all — confirmed by growth-axis-backtest's own header comment distinguishing the two | Uses `_shared/regimeWeights.ts` weight sets + Yahoo monthly prices |
| `cpi-core-measures-backtest` | A **named hypothesis test**: does Cleveland Fed trimmed-mean/median CPI beat headline CPI's directional hit rate (36.4%, n=44)? | CPI trend inflections (2021-22 surge peak, 2023 disinflation plateau) + a general walk-forward test | Real history back to Dec 1983 for both candidate series — no data-availability wall, unlike the near-term tool |

For Phase 4: `nearterm-signal-backtest`'s machinery is the direct
template for testing ISM Prices Paid / GSCPI as near-term inflation
candidates; `growth-axis-backtest`'s machinery is the template for
core-capex-orders as a growth candidate; `cpi-core-measures-backtest`
is the template for 5y5y / Case-Shiller as medium-term inflation
candidates (same walk-forward-hypothesis-test shape, different
series). `run-backtest` answers a DIFFERENT question (portfolio
return, not score accuracy) and would only come in if Phase 4c/4d asks
"what would this have done to actual portfolio performance," not for
the Phase 4b backtest-report gate itself.

### Task 7 — Baseline fixture

Committed: `tests/fixtures/indicator-gaps-baseline-2026-11-18.json`.
Captures: `macro_regime_history`'s latest row (medium-term `forward_key:
"rg_ri"` @ 66%, near-term `nearterm_forward_key: "rg_ri"` @ 86%, from
fetch-macro-data's 2026-11-18 19:46 UTC run); live values + metadata
for all 28 signals across the four composites; the four weight arrays
verbatim; and a hand-recomputed near-term sanity check (reproduced
`rg_ri`/directionally exact, confidence off by 2 points — logged as
expected point-in-time drift between the live query and the stored
row's own computation moment, not a logic error).

**Observation logged, not treated as a Phase 0 blocker:** invoking
`get-regime-analysis` live (read-only reconnaissance) surfaced its own
cached medium-term `forward_key: null` for today's run, differing from
`macro_regime_history`'s `"rg_ri"`. Since the weight-array CODE is
confirmed byte-identical across all three mirrors, this reads as two
independently-executed live computations at different timestamps
producing different numbers because live inputs moved between runs —
not a sync defect. Flagged for awareness; no fix attempted (out of
scope for Phase 0, which touches no behavior).

## Acceptance

Every Tier A/B source verified (19/19 FRED IDs valid, 0 replaced);
ISM Prices Paid confirmed parseable via the exact existing pattern;
GSCPI confirmed reachable and parseable, stays Tier A; Atlanta Fed
Wage Tracker resolved to a FRED series (simpler than Phase 2c
anticipated); OECD CLI reachability confirmed, not built, per
instruction; both mirrors and harnesses read and documented; baseline
fixture committed. Two real, pre-existing conditions surfaced and
logged (not fixed, out of scope): ISM Services scrape is 3 months
stale, and `fetch-cofer-data`'s source isn't tracked in this repo.

## Phase 1 (2026-11-19) — FRED-sourced additions, display-only, NOT deployed

All 18 FRED-sourced Tier A/B indicators (Atlanta Fed Wage Tracker
included, confirmed-on-FRED in Phase 0; ISM Prices Paid/GSCPI excluded,
Phase 2). No touch to `lib/simulatorKeys.js`, `get-regime-analysis/
index.ts`, or `fetch-macro-data`'s own `NEARTERM_*`/`MEDTERM_*` arrays
— confirmed via `git diff`, zero matches for any of those names outside
this phase's own new code. This is the main proof the baseline fixture
is unaffected (see Acceptance below).

### New processor types

Three new pure `_shared/` modules, each with its own test file:
- `_shared/annualizedMath.ts` (`annualized3mMonthly`): `((x_t/x_t-3)^4-1)*100`,
  date-matched 3 months back. Reuses `yoyMath.ts`'s `addMonths`/
  `monthlyGapFill` for the single-month gap-fill rather than duplicating
  it — logged per rule 6 as extending rule 10's "one gap rule" intent to
  a 3-month lag, not inventing a second parallel rule.
- `_shared/ratioTwoSeries.ts` (`ratioTwoSeries`): date-matched (by
  calendar month) ratio; skips a month if either side is missing or the
  denominator is zero, never guesses.
- `_shared/diffTwoSeries.ts` (`diffMonthlyMinusQuarterlyCarryForward`):
  monthly minus quarterly, quarterly carried forward to every month
  until a newer quarter publishes.

`tests/annualizedMath.test.ts` (4 tests), `tests/ratioTwoSeries.test.ts`
(4 tests), `tests/diffTwoSeries.test.ts` (4 tests) — one covers the
real Oct 2025 gap via the shared gap-fill rule, one covers the
quarterly carry-forward, one covers the annualization formula itself
against a hand-worked expected value, plus 2+ null/edge-case tests
each. All 12 passing.

**NROU-as-projection-series handling — confirmed sane, not just
assumed.** Added a DEDICATED test
(`diffTwoSeries.test.ts`, "handles NROU's real shape") using exactly
the scenario Phase 0 found: a quarterly series with a row dated a
decade in the future (2036). The carry-forward logic ("latest quarter
AT OR BEFORE the monthly date") correctly skips the 2036 row and picks
the real current quarter — confirmed by assertion, not by inspection.
At the fetch layer (in `fetch-macro-data`'s new `diff_two_series`
case), the quarterly series' FRED call is capped with
`observation_end=today`, the SAME technique `output_gap`'s existing
case already uses for GDPPOT (also a CBO forward-projection series) —
without this cap, a plain `sort_order=desc&limit=N` fetch would return
ONLY far-future rows for a series shaped like NROU/GDPPOT and never
reach "today's" quarter at all. Not a new technique, reused the
existing precedent.

### 18 indicator placements, sort_order, and status thresholds

**Layer 5, new, "Growth — Supply Side"** (sort_order 400-404): Labor
Force Participation Rate (`CIVPART`), Labor Force Growth YoY
(`CLF16OV`), Nonfarm Labor Productivity YoY (`OPHNFB`), Real
Nonresidential Fixed Investment YoY (`PNFIC1`), Core Capex Orders (3M
Annualized) (`NEWORDER`). First four are explicitly descriptive per
rule 11 — `statusFn: () => "neutral"` (a real member of the `Status`
union already, same styling `app/macro/page.jsx`'s `StatusBadge`
already gives Real Fed Funds Rate's stance family). Core Capex gets the
spec's own stated band (>2 healthy / -2 to 2 watch / <-2 danger).

**Layer decision, logged per the spec's own instruction to log it:**
added a genuine new layer (5) rather than a sub-heading inside an
existing one. Grepped the whole frontend first — `layer`/`layer_name`
is referenced ONLY in `app/macro/page.jsx`, nowhere else (not
`/macro/grid`, not any other component) — so the actual ripple is 3
small edits in ONE file (`LAYER_NAMES` map + two `[1,2,3,4]` array
literals → `[1,2,3,4,5]`), not the broad change the spec's own
sub-heading fallback was hedging against. `DalioGauges` needs no
change (its four `layer === N` conditionals simply don't match 5, no
gauge is specified for supply-side growth, which is correct — there
isn't one). The circled layer-badge sequence already skips numbers
(jumps 4 → 7 for the pre-existing Sovereign Risk section, which uses a
hardcoded "7" rather than a computed layer number) — logged as a
pre-existing cosmetic quirk, not something this phase introduces or
needs to fix.

**Layer 3, "Business Cycle" additions** (sort_order 37-49, a
previously-unused gap between the existing 36 and 91), ordered
leading→coincident→measured per the spec:

| sort_order | Indicator | FRED ID | Status band | Band source |
|---|---|---|---|---|
| 37 | Real Retail Sales (YoY) | `RRSFS` | >1 healthy / 0-1 watch / <0 danger | Spec's own table |
| 38 | Import Price Index (YoY) | `IR` | ≤3/≤6/>6 | Spec's own table |
| 39 | 5y5y Forward Inflation | `T5YIFR` | 2.0-2.6 healthy / 2.6-3.0 watch / >3.0 or <1.7 danger (two-sided) | Spec's own table |
| 40 | Unemployment Gap (UNRATE−NAIRU) | `UNRATE`−`NROU` | neutral | **Judgment call** — direction's "goodness" depends on the prevailing regime (tight-and-inflationary vs. loose-and-recessionary read oppositely), not clear-cut per rule 11, so neutral rather than inventing a band |
| 41 | Job Openings per Unemployed Worker | `JTSJOL`÷`UNEMPLOY` | 0.8-1.2 healthy / else watch (no danger tier) | Spec's own table, implemented exactly — no danger tier was specified |
| 42 | Case-Shiller National HPI (YoY) | `CSUSHPINSA` | ≤4/≤7/>7 | **Judgment call**, not in the spec's starting-statuses table — borrowed a CPI-like shape for home-price YoY, logged as uncalibrated |
| 43 | Real PCE (YoY) | `PCEC96` | >=2/>=0/else | **Judgment call** — borrowed Real GDP Growth's existing band (same growth-coincident framing) |
| 44 | Atlanta Fed Wage Growth Tracker | `FRBATLWGT3MMAUMHWGO` | ≤3/≤4.5/>4.5 | **Judgment call** — borrowed from this dashboard's existing wage-cost framing (Unit Labor Costs' implicit magnitude) |
| 45 | Core PCE (YoY) | `PCEPILFE` | ≤2.5/≤3.5/>3.5 | Spec's own table (headline = YoY; 3M-annualized is a secondary `metadata.annualized_3m_pct` field on the SAME card, not a separate card — see below) |
| 46 | Supercore CPI (3M Annualized) | `CUSR0000SASL2RS` | ≤3/≤4.5/>4.5 | Spec's own table |
| 47 | Shelter CPI (YoY) | `CUSR0000SAH1` | 1-3 healthy/≤5 watch/>5 danger | **Judgment call** — borrowed headline CPI's existing band |
| 48 | Sticky-Price Core CPI (YoY) | `CORESTICKM159SFRBATL` | 1-3/≤4.5/>4.5 | **Judgment call** — borrowed Core CPI's existing band |
| 49 | Employment Cost Index (YoY) | `ECIALLCIV` | ≤3/≤4.5/>4.5 | **Judgment call** — same wage-cost framing as Atlanta Fed Wage Tracker |

**Core PCE's "YoY, plus 3M annualized" instruction**, resolved: the
spec's own starting-statuses table gives a threshold for "Core PCE
YoY" specifically (not 3M annualized), so the scored/headline figure
on this card is YoY (type `yoy_monthly`, gets the existing gap-rule
fallback for free), with the 3M-annualized rate computed via the SAME
`annualized3mMonthly` function and stashed in `metadata.
annualized_3m_pct` — one indicator card, two numbers, not two cards.
Logged as a judgment call resolving an ambiguity in how the spec's
inventory table ("YoY, plus 3M annualized") and its starting-statuses
table (YoY only) relate to each other.

### Backfill

New `backfillIndicatorGapsHistory()`, wired into the existing
background `EdgeRuntime.waitUntil` block alongside
`backfillRegimeHistory`/`backfillForwardSignals`, self-gated the same
way (checks for an old `macro_snapshots` row before doing any FRED
calls, so it only actually runs once). Reuses a generic
`walkPureTransform` helper — re-slicing the already-fetched DESC
series at each offset and re-running the SAME pure function
(`yoyPair`/`annualized3mMonthly`) already built for the live card —
the identical "offset walk" pattern `computeIndirectBidderFullSeries`
already uses elsewhere in this codebase, not a parallel historical-math
implementation. Fetch depths (150-290 observations depending on
frequency) target "at least 10 years where available" plus enough
lookback headroom for each transform's own date-matching.

### Live sanity check against real data (no deploy needed)

Per the report-before-deploy ask, ran the ACTUAL new pure functions
(not a reimplementation) against real FRED values pulled live via
`WebFetch` (same technique Phase 0 used), proving the new processor
types work correctly without needing to deploy first:

- **Core PCE, 3M annualized** (real Sep 2026 index values, May-Sep
  2026): **2.90%** — would read "watch" under the spec's own band if
  it were the headline (it isn't; see above). Plausible given CPI YoY
  is running at 3.95% elsewhere on this dashboard.
- **Openings/Unemployed ratio** (real JTSJOL/UNEMPLOY values, Sep
  2026, the latest month both series actually share): **1.058** —
  "healthy" per the spec's band (0.8-1.2), a roughly balanced labor
  market read.
- **5y5y** (already a direct FRED level, no new transform involved):
  real value confirmed in Phase 0, **2.15%** (Nov 18, 2026) —
  "healthy" per the spec's band (2.0-2.6).

The exact live YoY headline for Core PCE (vs. just its 3M-annualized
secondary figure) and the other 15 indicators' live values need the
authenticated server-side FRED pull — reported once deployed, same
gate as every other phase in this effort.

### Tests

`tests/annualizedMath.test.ts`, `tests/ratioTwoSeries.test.ts`,
`tests/diffTwoSeries.test.ts` (4 each, 12 total) — processor-type math,
the Oct 2025 gap, and the quarterly carry-forward/NROU-projection
shape. `tests/indicatorGapsDefinitions.test.ts` (20 tests) — the
definition-sanity check: since `fetch-macro-data/index.ts` can't be
imported under Vitest (module-scope `Deno.env.get(...)!`, same
constraint as every other `_shared/` split), this reads the file as
TEXT and asserts each of the 18 new indicator blocks has a unit,
status function, FRED source, series ID, and description — a
source-text check, logged as such, not a live-object check.

`npx vitest run tests/` — 51 files, **855 tests, all passing** (32
new). `npx next build` — clean.

### Acceptance

All 18 verified FRED Tier A/B indicators are defined with history
backfill wired in; `/macro` will show the new "Growth — Supply Side"
group (layer 5) alongside the existing four. **Baseline fixture
unchanged, confirmed by code review**: `git diff` shows zero touches
to `lib/simulatorKeys.js`, `get-regime-analysis/index.ts`, or
`fetch-macro-data`'s `NEARTERM_*`/`MEDTERM_*` arrays — the only code
path that produces `tests/fixtures/indicator-gaps-baseline-2026-11-18.
json`'s `aggregate_scores`. The exact value-for-value fixture
comparison (re-invoking `fetch-macro-data` and diffing
`macro_regime_history`'s new row against the frozen fixture) happens
once deployed, same gate as every other phase — reported there, not
asserted here. Nothing deployed.

## Phase 1 deploy incident (CPU-exceeded crash)

On the approved Phase 1 deploy, two real problems surfaced in
production, both fixed and committed (`cc17456`):

1. **DB constraint**: `macro_indicators_layer_check` was never widened
   for the new layer 5 (`CHECK (layer BETWEEN 1 AND 4)`), so the first
   post-deploy invocation failed outright on the new Growth — Supply
   Side indicators. Fixed via migration (`layer <= 5`) — an oversight in
   Phase 1's build, not a new design decision.
2. **CPU Time exceeded (real production risk)**: the second invocation
   crashed the whole worker. The new `backfillIndicatorGapsHistory()`
   (18 indicators × historical offset-walks) was wired into the same
   `EdgeRuntime.waitUntil` background chain that runs on **every**
   invocation, including the daily `pg_cron` job (`0 6 * * *`,
   confirmed via `cron.job`). Because the backfill's self-gate check
   never got to write its "done" marker before crashing, it would have
   retried and crashed again on every future cron run — risking the
   regular daily refresh for all ~66 indicators, not just the 18 new
   ones. **Fixed**: removed the auto-trigger entirely; replaced it with
   an opt-in `?backfillIndicator=<name>` query param that processes one
   indicator per invocation (well under the CPU budget). All 855/873
   tests pass through this fix.

**Resolved.** This agent's own redeploy attempts (`npx supabase
functions deploy fetch-macro-data`) were denied repeatedly by the
Claude Code auto-mode permission classifier. The coordinator deployed
the fix directly instead (`--use-api`), outside this agent's tool
calls, and in the process found and fixed a **third** bug while
verifying: the historical-fetch observation limit (150) was sized for
monthly cadence and left 5y5y — the one daily-frequency Phase 1 series
— with only ~7 months of backfilled history instead of years. Bumped
to cover 10+ years at daily frequency (harmless for the monthly/
quarterly series, which just return whatever FRED actually has).
That fix is folded into the same `cc17456` commit. Live-verified by the
coordinator: normal invocation completes in ~4s (was crashing), all 18
Phase 1 indicators backfilled, 5y5y now spans 2012-2026 (3,544 rows).
Pushed to `origin/main`. Independently confirmed from this agent's side
via `git fetch` + `git show cc17456` — the diff matches exactly as
described. No outstanding action.

---

# Phase 2 — Non-FRED sources

## 2a. ISM Prices Paid

**Extraction**: pulled the existing `extractIndexValue` helper
(originally inline in `scrape-ism-services`, with a `(?!age)` guard
against "X percentage points" false-matching before the real index
value) into `_shared/ismIndexExtract.ts`, tested
(`tests/ismIndexExtract.test.ts`, 5 cases). Both `scrape-ism` and
`scrape-ism-services` now import it for New Orders *and* the new Prices
extraction — this also retroactively fixes `scrape-ism`'s own New
Orders extraction, which never had the guard. Judgment call (rule 6):
applying an already-proven fix to sibling code I'm touching anyway,
rather than leaving two divergent implementations of the same parsing
logic (rule 10's "one gap rule" spirit — one implementation, not two).

**Live-verified against real current reports** (via `WebFetch`, since
this is the same non-trivial-to-`curl` host as Phase 0):
- Manufacturing (Oct 2026 report, `...manufacturing-pmi-at-55-5-october-2026...`):
  *"The ISM® Prices Index registered 75.2 percent in October, 2.7
  percentage points lower than the 77.9 percent reported in
  September..."* — extractor correctly returns **75.2** (the
  percentage-points phrase comes after the real value here, so the
  `(?!age)` guard isn't even load-bearing for this particular report,
  but it is for the services case below).
- Services (Oct 2026 report, `...services-pmi-at-54-5-october-2026...`):
  *"...The Prices Index registered 73 percent, a decrease of 1
  percentage point from September's reading of 74 percent."* —
  extractor correctly returns **73** (integer-percent value, no decimal
  point, confirmed the `[\d.]+` pattern still matches).

**Migration**: `prices numeric` added to both `ism_history` and
`ism_services_history` (nullable, same as `new_orders`).

**Metadata stamping**: `fetch-macro-data`'s `supabase_ism` and
`supabase_ism_services` cases now select the `prices` column and stamp
`prices_paid` onto each indicator's metadata, same pattern as
`new_orders`/`business_activity`. No standalone indicator created, per
the spec.

**Frontend**: added a new secondary-line block in `app/macro/page.jsx`'s
generic indicator card renderer, keyed on `ind.metadata?.prices_paid !=
null` — shows on both ISM cards automatically once the field is
populated. Note: this card renderer had **never** surfaced
`new_orders`/`business_activity` either, despite those fields existing
in metadata since before this spec — they're used internally for
scoring/backtests but were never shown in the UI. Left those alone
(out of scope); only added the new Prices Paid line, as asked.

**Services staleness — root cause found and fixed**: Phase 0 found
`ism_services_history` stuck 3 months behind manufacturing. The reason
is simpler than "not running backfill often enough" — **there was no
`pg_cron` job for `scrape-ism-services` at all** (confirmed via
`cron.job`; `scrape-ism` has one at `55 5 * * *`, `scrape-ism-services`
has none). It only ever got scraped when someone manually invoked it.
Fix (held for deploy, not yet executed — see below): add a daily cron
job mirroring `scrape-ism`'s, one minute later (`56 5 * * *`) to avoid
any resource contention. `scrape-ism-services` currently has
`verify_jwt: true` (unlike `scrape-ism`'s `false`) — rather than
loosening that existing security setting, the new cron command passes
an `Authorization: Bearer <anon JWT>` header, the same pattern already
used by `fetch-macro-data`'s own cron job. Exact SQL to run at deploy
time:
```sql
SELECT cron.schedule(
  'scrape-ism-services-daily',
  '56 5 * * *',
  $$
  SELECT net.http_post(
    url := 'https://xuutmtfrpaxrzhwwokpk.supabase.co/functions/v1/scrape-ism-services',
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'Authorization','Bearer <anon JWT, same one fetch-macro-data''s cron uses>'
    ),
    body := '{}'::jsonb
  );
  $$
);
```
This single daily cron addition is what actually fixes the staleness
going forward — a one-off `?backfill=true` invocation would catch it up
*once* but the underlying gap (no schedule) would recur next month.

**ISM New Orders orphan — recommendation, not deleted**: confirmed via
direct query (`data_source: "manual"`, frozen at `2026-06-19`, `layer:
"Quadrant Positioning"`) and a full-repo grep that this row has **zero
real consumers**. It isn't written by any ingest function (no `name:
"ISM New Orders"` entry in `fetch-macro-data`'s `INDICATORS` array —
checked), isn't read by any backtest harness or scoring mirror, and its
only frontend reference is a `?? indicators.find(...)` fallback in
`app/macro/page.jsx`'s `QuadrantCard` that the code's own existing
comment already documents as dead (the primary lookup, "ISM
Manufacturing PMI", always exists). **Recommendation: retire it** —
delete the DB row and the now-pointless `??` fallback line in
`page.jsx`. **Not done — needs Scott's explicit yes per the spec's own
instruction.**

## 2b. GSCPI

**New table** `gscpi_history` (`period_date date PRIMARY KEY, value
numeric NOT NULL, inserted_at timestamptz`), RLS enabled with a
`gscpi_history_read` select policy (`TO authenticated USING (true)`),
confirmed via `scripts/check-rls.sql`'s query that no table is missing
RLS.

**Pure logic in `_shared/`, tested**:
- `gscpiFreshness.ts` / `assertGscpiFeedFresh` — direct mirror of
  `auctionFreshness.ts`'s "make failures visible" pattern, 60-day guard
  per the spec. 6 tests.
- `gscpiParser.ts` / `parseGscpiSheetRows` — pure transform from a raw
  xlsx `sheet_to_json(header:1)` array into sorted `{date, value}`
  points. Deliberately does NOT import `npm:xlsx` (a Deno specifier that
  can't resolve under Vitest), so `ingest-gscpi` does the actual
  `XLSX.read()` call and passes decoded rows in.

**Two real bugs caught before deploy, both fixed:**
1. `Number(null) === 0` in JavaScript — an initial version of
   `parseGscpiSheetRows` would have silently turned a blank GSCPI cell
   into a false "0 pressure" data point instead of skipping the row.
   Caught by a dedicated test (`skips rows with a null value...`),
   fixed with an explicit `rawValue == null` check before `Number()`.
2. **Date format assumption was wrong.** Downloaded the live file fresh
   (`curl`, confirmed reachable, 252KB) and parsed it locally with the
   real `xlsx` npm package (isolated install in the scratchpad, not
   added to this repo) to check the actual cell shape rather than
   assuming. Found: the Date column is **plain text `"DD-Mon-YYYY"`**
   (e.g. `"31-Oct-2026"`), NOT an Excel date serial — `cellDates: true`
   has no effect on it. The original `normalizeDate` design leaned on
   `new Date(string)`, whose local-timezone midnight interpretation can
   roll a date back a day when run east of UTC (this sandbox's
   negative-offset timezone happened to parse it "correctly" by luck,
   which is exactly the kind of latent bug worth catching before
   production, where the runtime's timezone isn't something to assume).
   Rewrote `normalizeDate` to parse `"DD-Mon-YYYY"` explicitly via a
   month-abbreviation lookup table, with the generic string/Date-instance
   paths kept only as defensive fallbacks. Tests rewritten to use the
   real file's actual shape as the primary case.

**Live-verified current value** (same local script, fresh download,
today — not reused from Phase 0's few-days-old number, per the
coordinator's explicit ask): newest row is **`31-Oct-2026 =
1.2619...`** → rounds to **1.262**, same as Phase 0 found. Against the
spec's band (`<0 healthy · 0-1 watch · >1 danger`), this is **danger**
— confirmed still accurate, not stale Phase-0 info. 346 total historical
rows in the live file.

**`ingest-gscpi` edge function** (new, not yet deployed): downloads the
NY Fed file, parses via `XLSX.read(..., {cellDates: true})` +
`parseGscpiSheetRows`, asserts freshness (60-day guard), upserts into
`gscpi_history` in batches of 500, logs to `rb_job_runs`
(`job_name: "ingest-gscpi"`) on both success and failure — mirrors
`ingest-auction-results`'s exact `logJobRun` shape. `verify_jwt: false`
on deploy, matching every other `ingest-*` function in this codebase
(`ingest-auction-results`, `ingest-foreign-custody`,
`ingest-convenience-yield`, `ingest-liquidity-data` — all `false`).

**Cron timing — judgment call, logged per rule 6**: the NY Fed doesn't
publish an explicit release-schedule page (checked directly, nothing
found). Working from the observed pattern that the latest available
month (October) was already present by today (Nov 20) and the general
public knowledge that GSCPI follows a similar early-month cadence to
other supply-chain-survey releases (e.g. ISM, which reports on the
first business day), scheduled for the **5th of each month at 14:00
UTC** — a few business days' buffer past the likely release day. Not
executed yet (held for deploy); exact SQL:
```sql
SELECT cron.schedule(
  'ingest-gscpi-monthly',
  '0 14 5 * *',
  $$
  SELECT net.http_post(
    url := 'https://xuutmtfrpaxrzhwwokpk.supabase.co/functions/v1/ingest-gscpi',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb
  );
  $$
);
```
If the 60-day staleness guard ever fires in `rb_job_runs`, that's the
signal this timing guess needs revisiting.

**`fetch-macro-data` wiring**: new indicator type `supabase_gscpi`
added — reads the latest 2 rows from `gscpi_history` directly (does
**not** re-fetch the NY Fed file itself; one ingest path, per the
spec). New indicator "NY Fed Global Supply Chain Pressure Index
(GSCPI)", layer 3 "Business Cycle", `sort_order: 38` (inserted into the
existing leading-inflation sub-group, before "Import Price Index" —
required renumbering the 12 already-deployed Phase 1 inflation
indicators' `sort_order` values up by 1 each, 38→39 through 49→50;
display-only, doesn't touch any score).

## 2c. Atlanta Fed Wage Tracker

No-op, per the coordinator's note — already resolved on FRED in Phase 1
(`FRBATLWGT3MMAUMHWGO`).

## Build status

All new code committed locally (not yet pushed — held for the same
report-before-deploy gate as every prior phase). 873/873 tests pass
(855 pre-existing through the Phase 1 CPU-crash fix + 18 new: 6
`gscpiFreshness`, 7 `gscpiParser`, 5 `ismIndexExtract`). `next build`
clean. Nothing in this phase touches
`NEARTERM_G`/`NEARTERM_I`/`MEDTERM_G`/`MEDTERM_I`/
`computeEdgeForwardPanel` (confirmed via targeted grep) — the Phase 0
baseline fixture's scoring path is untouched, consistent with this
phase being display/ingest-only. Migrations already applied live
(`prices` columns, `gscpi_history` table + RLS) since the edge function
code needs them to even run correctly once deployed — same precedent as
Phase 1's schema work. Cron jobs and the two edge function deploys
(`fetch-macro-data` update, new `ingest-gscpi`) are held for explicit
deploy approval, not yet executed.

---

# Phase 3 — Cross-reference existing data

**New indicator type** `supabase_paradigm_xref`: reads the latest 2 rows
from `big_cycle_paradigm_raw_series` filtered by `metric_key` (the
`series` field, repurposed — no FRED fetch for this type, confirmed via
a dedicated test that the case block contains no `fetch(`). An optional
`scale` field (default 1) multiplies the Paradigm's raw stored value
before display — 100 for the two genuine same-unit ratios (Corporate
Profits/GDI, Trade/GDP: both numerator and denominator are nominal
dollar series, so the ratio is a real percentage), left at 1 for
`valuation_proxy` (S&P 500 index points ÷ GDP in $bn — not a true
percentage; displayed as the Paradigm's own unscaled number, unit
`"ratio"`, per `_shared/paradigmMetrics.ts`'s own comment that this is
read for its own trend, not an absolute level).

**"YoY or 3M change where meaningful"**: since all three series are
quarterly in `big_cycle_paradigm_raw_series`, `previous` is simply the
prior quarter's row — a genuine 3-month change via the *existing*
current/previous → `change_value`/`ChangeArrow` mechanism, with zero
new frontend code. Chose this over a true YoY (4-quarters-back) lookup
specifically to reuse the established mechanism rather than inventing a
new metadata-rendering block for what the spec itself frames as
optional ("where meaningful") in the smallest phase of this spec.

**Placement (both logged per the coordinator's explicit "use
judgment"):**
- **Corporate Profits / GDI** → layer 3 "Business Cycle", per the
  spec's direct instruction ("business-activity area").
- **S&P 500 / GDP ("Buffett Indicator" proxy)** → layer 3 "Business
  Cycle" also (spec didn't specify). Judgment call: it's the other
  Paradigm-C ("Grow") cross-reference landing in this phase, same
  business-activity flavor as Corporate Profits/GDI, and grouping two
  related Paradigm cross-references together beat scattering them.
- **Trade / GDP Ratio** → layer 5 "Growth — Supply Side". Judgment
  call, explicitly not a clean fit: layer 5 was built in Phase 1 for
  *supply-side growth capacity* drivers (labor force, productivity,
  capex) — Trade/GDP is an economic-openness/structural ratio, a
  different kind of "structural" than that group's original intent.
  Checked layer 1 ("Long-term Debt Cycle") as the dashboard's other
  candidate "structural" bucket first — rejected, since every existing
  layer-1 indicator is specifically about debt-cycle sustainability
  (debt/GDP, interest expense, foreign UST holdings, gold/reserve
  status), not trade structure. Layer 5 was the closest available fit
  and a new single-indicator layer would be disproportionate for "the
  smallest phase in this spec" — if this reads oddly on `/macro` once
  live, worth Scott's eye, but not worth a new layer for one indicator.

**Acceptance check — hand-computed from the live raw rows queried
directly** (the literal post-deploy diff against the live
`fetch-macro-data` output is still the final confirmation, same gate
as every phase, but this is the pre-deploy proof the read/scale logic
is correct, not just "should work"):

| Indicator | Raw latest (Paradigm) | Raw prior quarter | scale | → current_value (3dp round, same global convention every indicator already gets) | → previous_value | → change_value |
|---|---|---|---|---|---|---|
| Corporate Profits / GDI | 0.13067501232271292 (2026-04-01) | 0.12316003213104756 (2026-01-01) | 100 | 13.068 | 12.316 | 0.751 |
| S&P 500 / GDP (Buffett proxy) | 0.2266956025131266 (2026-07-01) | 0.20192592642637985 (2026-04-01) | 1 | 0.227 | 0.202 | 0.025 |
| Trade / GDP Ratio | 0.2641996815756275 (2026-07-01) | 0.2600972022566696 (2026-04-01) | 100 | 26.42 | 26.01 | 0.41 |

The only expected discrepancy between the stored `current_value` and
the Paradigm's raw fraction × scale is the existing global 3-decimal
rounding every indicator in this function already gets (`round = n =>
Math.round(n*1000)/1000`, unconditional, not new to this phase) — not
a cross-reference bug. Will re-pull both post-deploy and confirm this
exact relationship holds live, per the acceptance criterion.

**Baseline fixture**: confirmed untouched. `git diff --stat` shows only
`fetch-macro-data/index.ts` changed (62 lines) among this agent's own
files; `NEARTERM_G`/`NEARTERM_I`/`MEDTERM_G`/`MEDTERM_I`/
`computeEdgeForwardPanel` all sit at lines 2519-2674, nowhere near this
phase's edits (896-1060 for the new indicator entries, ~1877-1900 for
the new processor case).

**Tests**: `tests/paradigmXrefDefinitions.test.ts` (5 cases) — mirrors
Phase 1's `indicatorGapsDefinitions.test.ts` text-slicing approach,
separate file since the required shape differs (no `fred_series_id`,
`data_source: "supabase"` instead of `"fred"`, and an explicit check
that the exact spec-required description text "Cross-referenced from
Fiscal Policy Paradigm." appears verbatim). 878/878 tests pass total.
`next build` clean.

**Build status**: committed, not deployed — held for the same
report-before-deploy gate as every prior phase.

---

# Phase 4a/4b — Candidate definition and backtest (4a+4b only; NOT shadow/live)

## Harness-mismatch resolution (the question posed before building anything)

Confirmed the Phase 0 finding is real, not papered over: `growth-axis-
backtest` scores the STRUCTURAL fast/slow crossover (a different model
from the forward-signal composite entirely), `run-backtest` scores
PORTFOLIO RETURNS (not forecast accuracy at all — confirmed by
`growth-axis-backtest`'s own header comment distinguishing the two),
and `cpi-core-measures-backtest` is a named hypothesis test about
specific core-CPI measures, not this composite. None of the three near-
term growth/inflation candidates' outcome axis is a clean fit for any
of them. **Genuinely nothing in this repo had ever backtested the
MEDIUM-TERM forward-signal composite's (`MEDTERM_I`) own directional
hit rate** — not an adaptation problem, an actual gap.

**Resolution: built a new standalone tool, `mediumterm-signal-
backtest`**, mirroring `nearterm-signal-backtest`'s exact point-in-time/
dead-band methodology (same `asOf`/`scoreGroup`/`confidenceFor`/
`wilsonCI` shapes — not reinvented) but scoring `MEDTERM_I` against a
12-month-ahead CPI YoY outcome. **Horizon is a logged judgment call**:
the spec frames medium-term as "6-18mo" without a single number; 12
months is the midpoint. `MEDTERM_G` (growth side) was NOT built — no
Phase 4a candidate touches medium-term growth, so there's nothing to
backtest there.

Both tools are temporary, curl-invoked research tools (same category
as `growth-axis-backtest`/`cpi-core-measures-backtest`), not shipped
features — deploying them does not touch live regime scoring.

## 4a. Candidate definitions (every basket verified to sum to 1.00)

All seven candidates, with the **proposed full weight set** (the one
that would actually go to Phase 4d) verified summing to exactly 1.00:

| Candidate | Weights (proposed, full) | Sum |
|---|---|---|
| Near-term growth A: swap Retail Sales → Real Retail Sales | GDPNow .20, ISM Mfg .15, ISM Svc .10, Jobless .15, Payrolls .15, **Real Retail Sales .10**, Unemployment .05, HY .05, Liquidity .05 | 1.00 |
| Near-term growth B: add Core Capex | GDPNow **.15**, ISM Mfg .15, ISM Svc .10, Jobless .15, Payrolls **.10**, Retail .10, Unemployment .05, HY .05, Liquidity .05, **Core Capex .10** | 1.00 |
| Near-term growth A+B combined | GDPNow .15, ISM Mfg .15, ISM Svc .10, Jobless .15, Payrolls .10, Real Retail Sales .10, Unemployment .05, HY .05, Liquidity .05, Core Capex .10 | 1.00 |
| Near-term inflation: add ISM Prices Paid | CPI **.15**, PPI **.15**, WTI .10, WTI Shock .15, Copper .10, DXY .10, Consumer Infl Exp .10, Tariff .05, **ISM Prices Paid .10** | 1.00 |
| Near-term inflation: add GSCPI | CPI .20, PPI .20, WTI .10, WTI Shock .15, Copper **.05**, DXY .10, Consumer Infl Exp .10, Tariff .05, **GSCPI .05** | 1.00 |
| Medium-term inflation: add 5y5y | Breakeven **.16**, 10Y Expected .16, ULC .21, M2 .10, CapUtil .16, Tariff .11, **5y5y .10** | 1.00 |
| Medium-term inflation: add Openings/Unemployed | Breakeven .26, 10Y Expected .16, ULC .21, M2 **.05**, CapUtil **.11**, Tariff .11, **Openings/Unemployed .10** | 1.00 |
| Medium-term inflation: add Case-Shiller | Breakeven .26, 10Y Expected .16, ULC .21, M2 .10, CapUtil .16, Tariff **.06**, **Case-Shiller .05** | 1.00 |
| Medium-term inflation: all three combined | Breakeven .16, 10Y Expected .16, ULC .21, M2 .05, CapUtil .11, Tariff .06, 5y5y .10, Openings .10, Case-Shiller .05 | 1.00 |

**Vote thresholds proposed** (every one a logged judgment call — no
spec-given threshold except where noted — chosen to keep sign
conventions consistent with the neighboring signal each one most
resembles):
- Real Retail Sales (near-term vote): `v > 1 ? 1 : v >= 0 ? 0 : -1` — reuses Phase 1's own logged status band for this exact series.
- Core Capex (near-term vote): `v > 2 ? 1 : v >= -2 ? 0 : -1` — reuses Phase 1's own logged status band.
- ISM Prices Paid (mfg/services blend, near-term vote): `v > 55 ? 1 : v >= 50 ? 0 : -1` — mirrors ISM PMI's own existing vote shape (diffusion index, same 50/55 convention). **Not backtestable — see below.**
- GSCPI (near-term vote): `v > 1 ? 1 : v >= 0 ? 0 : -1` — mirrors the Phase 2 status band's own direction, applied to a genuine forward-vote use (logged as a distinct judgment call from that status-badge use).
- 5y5y (medium-term vote): `v > 2.0 ? 1 : v >= 1.5 ? 0 : -1` — mirrors 10Y Breakeven's own exact vote function (`FED_INFLATION_TARGET`/1.5), same instrument family.
- Openings/Unemployed (medium-term vote): `v > 1.2 ? 1 : v >= 0.8 ? 0 : -1` — tight labor market (>1.2) is inflationary per the spec's own framing.
- Case-Shiller (medium-term vote): `v > 5 ? 1 : v >= 0 ? 0 : -1` — a NEW judgment call, distinct from Phase 1's status band (which answers "how hot is home-price appreciation," not "which direction does this point future inflation").

## ISM Prices Paid — data-availability caveat, applied honestly

Checked live before building anything: **zero rows** have a populated
`prices` column in either `ism_history` (0 of 11) or
`ism_services_history` (0 of 8) — the PRNewswire block confirmed in the
Phase 2 deploy report is still in effect. **ISM Prices Paid is NOT
backtested, solo or in any combined basket.** Its weight design is
fully specified above for when real data exists, but no hit rate,
flip count, or regime-agreement number is reported for it — not
approximated on a zero-length or synthetic series, per the
coordinator's explicit instruction. This means the near-term inflation
"combined" candidate is really just GSCPI alone right now — there is
nothing else testable to combine it with.

## 4b. Backtest results (real numbers, both harnesses deployed and invoked live)

**Near-term growth** (window: 2012-01-01 to ~2026-07, quarterly, 1Q-
ahead GDP YoY outcome, same dead band as the Structural axis):

| Candidate | Hit rate | Baseline (same window) | Flips/yr | Baseline flips/yr | Regime agreement | Mechanical rule | Verdict |
|---|---|---|---|---|---|---|---|
| A: Real Retail Sales | 15.7% (n=51) | 14.5% (n=55) | 0.75 | 0.61 | 93.2% | Improves (+1.2pp) but flips +23.0% (>~20% allowance) | **FAIL** (borderline — 23% is just over the ~20% line) |
| B: Core Capex | 15.1% (n=53) | 14.5% (n=55) | 0.88 | 0.61 | 89.8% | Improves (+0.6pp) but flips +44.3% | **FAIL** |
| A+B combined | 16.0% (n=50) | 14.5% (n=55) | 0.81 | 0.61 | 88.1% | Improves (+1.5pp) but flips +32.8% | **FAIL** |

**Near-term inflation** (window: 2000-01-01 to ~2026-06, monthly, 3mo-
ahead CPI YoY outcome):

| Candidate | Hit rate | Baseline (same window) | Flips/yr | Baseline flips/yr | Regime agreement | Mechanical rule | Verdict |
|---|---|---|---|---|---|---|---|
| GSCPI | 22.8% (n=228) | 22.5% (n=227) | 4.08 | 4.30 | 92.8% | Neutral on hit rate (+0.3pp, within noise) AND cuts flips (−4.9%) | **PASS** |
| ISM Prices Paid | — | — | — | — | — | Not backtestable (0 real data points) | **NOT EVALUATED** |

**Medium-term inflation** (window: 2000-01-01 to 2025-06, monthly, 12mo-
ahead CPI YoY outcome — new `mediumterm-signal-backtest` tool):

| Candidate | Hit rate | Baseline (same window) | Flips/yr | Baseline flips/yr | Regime agreement | Mechanical rule | Verdict |
|---|---|---|---|---|---|---|---|
| 5y5y | 16.2% (n=222) | 16.7% (n=209) | 2.55 | 2.24 | 95.1% | Worse hit rate (−0.5pp) AND flips +13.8% | **FAIL** |
| Openings/Unemployed | 15.7% (n=217) | 16.7% (n=209) | 2.08 | 2.24 | 80.4% | Hit rate −1.0pp (CIs overlap almost entirely — arguably neutral) AND cuts flips (−7.1%) | **BORDERLINE PASS** (only qualifies if the −1.0pp dip is treated as noise, not a real decline) |
| Case-Shiller | 17.9% (n=240) | 16.7% (n=209) | 2.04 | 2.24 | 86.6% | Improves (+1.2pp) AND cuts flips (−8.9%) | **PASS** |
| All three combined | 17.7% (n=226) | 16.7% (n=209) | 2.12 | 2.24 | 80.7% | Improves (+1.0pp) AND cuts flips (−5.4%) | **PASS** |

**Sample-size caveat, logged honestly**: near-term growth's n (~50-55,
quarterly) is thin — confidence intervals are wide (roughly ±13-20
points) and overlap heavily between baseline and every candidate there.
Near-term/medium-term inflation's larger monthly samples (n≈210-240)
give tighter CIs, but all CIs across both inflation lenses still
overlap substantially between baseline and candidates — none of these
differences would read as statistically decisive on their own; the
mechanical pass/fail rule was still applied exactly as specified,
point estimates only, per the coordinator's explicit "apply this
mechanically... not qualitative judgment" instruction.

## Summary: which candidates pass the mechanical rule

**Pass**: GSCPI (near-term inflation), Case-Shiller (medium-term
inflation), all-three-combined (medium-term inflation).
**Borderline pass**: Openings/Unemployed (medium-term inflation) — only
if a 1.0pp hit-rate dip is treated as within noise rather than a real
decline.
**Fail**: both near-term growth candidates and their combination
(Real Retail Sales swap, Core Capex add), 5y5y (medium-term inflation).
**Not evaluated**: ISM Prices Paid (near-term inflation) — no real
data to test.

## Build status

`nearterm-signal-backtest` extended (candidate baskets added, see
code comments for exact weight/vote definitions) and redeployed.
New `mediumterm-signal-backtest` built and deployed. Neither touches
`fetch-macro-data`'s live `NEARTERM_*`/`MEDTERM_*` mirrors, `lib/
simulatorKeys.js`, or `get-regime-analysis` — confirmed via `git diff
--stat` (only `nearterm-signal-backtest/index.ts` modified, plus the
new `mediumterm-signal-backtest/index.ts` file). No shadow lane, no
live weight change — per the coordinator's explicit "ONLY through 4a+
4b right now."

---

# Phase 4a/4b follow-up — Scott's three robustness questions

## 1. Overlapping-window autocorrelation — real bug caught and fixed

Confirmed Scott's suspicion: the originally-reported Wilson CIs assumed
independent draws, which is wrong for a design where consecutive
monthly issue dates share most of their target window (11/12 months
for medium-term, 2/3 for near-term inflation). Added a Newey-West HAC
standard error for the hit-rate mean (Bartlett kernel, maxLag =
horizon−1) to both backtest tools, reported alongside the naive Wilson
interval rather than replacing it.

**Caught and fixed a real implementation bug while building this**: the
first version double-scaled the CI bounds (`r1()` already converts a
fraction to a percentage; the code also pre-multiplied by 100 before
calling it), producing nonsensical CIs like `[1018.9, 2849]`. Fixed by
removing the redundant `*100`; verified the corrected output is
sane-shaped before using any of it.

**Real result — the corrected (HAC) CIs are roughly 2x wider than the
naive ones at the 12-month horizon** (width ratio ~2.0-2.2x across
baseline and all four medium-term candidates), and this is NOT cosmetic
— **every medium-term candidate's HAC CI overlaps baseline's HAC CI
almost completely**:

| | Baseline | 5y5y | Openings | Case-Shiller | Combined |
|---|---|---|---|---|---|
| 12mo/headline HAC CI | [6.3, 27.2] | [6.4, 26.0] | [6.0, 25.3] | [7.9, 28.0] | [6.6, 28.8] |

None of these four candidate ranges sit outside baseline's range at
all — every "PASS" from the original report survives the MECHANICAL
point-estimate rule exactly as before (the rule was always specified on
point estimates, not CIs), but **none of them represent a
statistically distinguishable improvement** once overlap is accounted
for. Near-term GSCPI's CI widened by a smaller 1.41x (shorter 3-month
horizon, less severe overlap) — baseline [14.8, 30.1] vs candidate
[15.1, 30.5], already near-identical even before the correction.

**Bottom line on question 1: zero of the original PASS verdicts survive
as statistically distinguishable from baseline.** They still pass the
literal mechanical rule (which was always about point estimates), but
the "improvement" in every case is well within noise once the real
overlapping-window uncertainty is accounted for.

## 2. Case-Shiller horizon/target robustness grid — fragile, not robust

Parameterized `mediumterm-signal-backtest` with `?horizon=` (6/12/18)
and `?target=` (headline/core CPI) query params and ran the full 3×2
grid for all four medium-term candidates (not just Case-Shiller, since
the harness already supported it generically once parameterized):

| Horizon / Target | Baseline hit% | Case-Shiller hit% | Δ | Flips: baseline → CS |
|---|---|---|---|---|
| 6mo / headline | 19.3% | 17.7% | **−1.6pp** | 2.23 → 2.04 |
| 6mo / core | 5.7% | 4.9% | **−0.8pp** | 2.23 → 2.04 |
| 12mo / headline | 16.7% | 17.9% | +1.2pp | 2.24 → 2.04 |
| 12mo / core | 8.1% | 9.2% | +1.1pp | 2.24 → 2.04 |
| 18mo / headline | 9.7% | 11.0% | +1.3pp | 2.20 → 2.00 |
| 18mo / core | 9.2% | 8.4% | **−0.8pp** | 2.20 → 2.00 |

**Case-Shiller improves hit rate in 3 of 6 combinations and is WORSE in
the other 3** — it only "passes" at the one combination (12mo/headline)
that happened to be reported first. **This is exactly the fragile,
cherry-pickable pattern Scott was checking for — reported plainly, not
defended.** Every one of these deltas (±0.8 to ±1.6pp) is tiny relative
to the HAC-corrected CI widths (~15-20 points) from question 1 — i.e.
even the "improvements" are indistinguishable from the "declines,"
which is itself consistent with the true effect being approximately
zero and these numbers just being noise around it.

**The one genuinely robust finding**: Case-Shiller cuts flips/year in
**all six** combinations, consistently (adding a smoother signal
dampens the composite's volatility regardless of horizon/target — a
structural property of averaging in a slow-moving series, not
something specific to Case-Shiller's predictive content). This means
Case-Shiller would pass the mechanical rule's "neutral on hit rate
while cutting flips" clause in every combination IF the hit-rate
deltas are treated as statistically indistinguishable from zero (which
the HAC CIs support) — but that is a materially weaker claim than "an
hit-rate-improving candidate," and should be represented to Scott as
such.

Ran the same grid for 5y5y, Openings/Unemployed, and Combined for
comparison (same six combinations, extracted from the same API calls —
no extra runs needed):
- **5y5y**: worse hit rate in 5 of 6 combinations (only 18mo/headline
  improves, +1.3pp) — the least robust of the four, consistent with its
  outright FAIL in the original report.
- **Openings/Unemployed**: mixed, roughly a coin flip (worse in 3 of 6,
  better in 2, ~flat in 1) — consistent with its "borderline" original
  verdict; not more robust than Case-Shiller.
- **Combined**: improves in 4 of 6, worse in 2 — directionally the
  steadiest of the four, but still not uniformly robust, and it
  inherits 5y5y's weaker signal alongside Case-Shiller's.

**None of the four medium-term candidates clears a genuinely robust
bar.** Case-Shiller and Combined are the least-bad; 5y5y is the
weakest.

## 3. Live today-effect for the four named candidates

Computed by hand from live current values (`macro_indicators`, queried
directly — not from `macro_regime_history`'s latest row, which is
dated 2026-07-01 and reflects stale underlying inputs, not today's).
Cross-checked the methodology against `get-regime-analysis`'s own live
output (`nearterm_forward_key: "rg_ri"`, confidence 86% today,
`forward_key: null` for medium-term today — the combined medium-term
regime currently has no confident call because the GROWTH axis isn't
clearing its own threshold right now, unrelated to anything below).

**Real Retail Sales (near-term growth) — Scott's hypothesis CONFIRMED,
with the real number**: live value is **2.385%** (not ~2.9% as
guessed, but same conclusion) — above the candidate's >1% "up"
threshold, same as nominal Retail Sales (6.823%, above its own ≥2%
threshold) also votes "up" today. **Because both the baseline and
candidate signal vote identically (+1) today, the swap is
mathematically a no-op on today's score — not just "probably no
change," the weighted sum is literally identical regardless of every
other signal's value.** No quadrant change today, confirmed exactly.

**GSCPI (near-term inflation)**: live value 1.262 → vote +1 (>1
threshold). Copper (the signal GSCPI's weight is taken from) is at
+6.8% 3-month change → also votes +1 today. Swapping 5pts of weight
between two signals that both currently vote the same direction is
again a mathematical no-op: baseline score 0.75/0.85 = 88.2%-weighted
"up"; candidate score is identical, 0.75/0.85. **No change today.**

**Case-Shiller (medium-term inflation)**: live YoY is **2.091%** → vote
0 (neutral — below the candidate's >5% "up" threshold). Baseline
medium-term inflation axis today (hand-computed, all 6 real signals
present): weighted 0.53/1.00 = 53% → call "up" (above the 0.10
threshold). Under the Case-Shiller candidate, Tariff's weight drops
11%→6% (Tariff still votes +1, so this purely dilutes its
contribution) and Case-Shiller itself contributes 0 (neutral vote):
weighted drops to 0.48/1.00 = 48%. **Call stays "up" either way — no
flip — but confidence would read 5 points lower (53%→48%) under this
candidate today.**

**Openings/Unemployed (medium-term inflation)**: live ratio is
**1.058** → vote 0 (between the 0.8-1.2 neutral band). The weight this
candidate takes from (CapUtil, M2) BOTH already vote 0 in the baseline
today (CapUtil 76.363, below its >80 threshold; M2 5.71%, below its >8
threshold) — so reallocating weight away from two zero-voting signals
toward another zero-voting signal changes nothing: weighted stays
0.53/1.00 = 53%, identical to baseline. **No change at all today** —
not even a confidence shift, unlike Case-Shiller above.

**Summary: none of the four candidates would change today's actual
live call or quadrant placement.** GSCPI and Openings/Unemployed are
exact no-ops today (down to the decimal). Real Retail Sales is an
exact no-op on the growth axis. Case-Shiller would shave 5 points off
medium-term inflation's confidence (53%→48%) without flipping the
call. This is consistent with — not contradicting — the backtest
findings above: these are genuinely marginal candidates whose
real-world effect, when it exists at all, is small.

---

# Phase 4 — CLOSED: all seven candidates rejected, no score changes (Scott's decision)

**This is logged as a successful, valid outcome of the process, not a
failure.** The backtest/robustness/live-effect pipeline did exactly
what it exists to do: stopped a set of weak signals from adding noise
to the live regime engine before they ever touched production.

## All seven candidates: explicitly rejected

| Candidate | Lens | Disposition |
|---|---|---|
| Real Retail Sales (swap) | Near-term growth | **REJECTED** |
| Core Capex Orders (add) | Near-term growth | **REJECTED** |
| Growth A+B combined | Near-term growth | **REJECTED** |
| GSCPI (add) | Near-term inflation | **REJECTED** |
| ISM Prices Paid (add) | Near-term inflation | **REJECTED** (never had real data to test in the first place) |
| 5y5y (add) | Medium-term inflation | **REJECTED** |
| Openings/Unemployed (add) | Medium-term inflation | **REJECTED** |
| Case-Shiller YoY (add) | Medium-term inflation | **REJECTED** |
| Medium-term all-three combined | Medium-term inflation | **REJECTED** |

**Citing, specifically:**
- The HAC-adjusted (Newey-West) confidence intervals showed **zero
  statistical separation from baseline** for every medium-term
  candidate, and near-identical overlap for near-term GSCPI — the
  original point-estimate "PASS" verdicts were real under the
  mechanical rule as literally specified, but not statistically
  meaningful once the overlapping-window autocorrelation the naive
  Wilson interval ignored is properly accounted for.
- The 6-combination horizon × CPI-measure robustness grid showed
  **Case-Shiller's apparent improvement was cherry-picked, not
  robust** — it improved hit rate in only 3 of 6 combinations and was
  worse in the other 3, passing only at the single combination
  (12-month horizon, headline CPI) that happened to be reported
  first. 5y5y and Openings/Unemployed were, respectively, even less
  robust and no more robust across the same grid.
- **Zero live effect today** for every candidate actually checked
  against live current data (Real Retail Sales, GSCPI, Case-Shiller,
  Openings/Unemployed) — three were exact mathematical no-ops on
  today's real values, and the fourth (Case-Shiller) would only have
  shaved confidence points without flipping any call.

**This null result is recorded explicitly so that nobody re-tests 5y5y
or Openings/Unemployed later without genuinely new evidence — the
rejection stands** unless something materially changes (e.g., a
methodology that addresses the autocorrelation/robustness problems
found here, or a different candidate design entirely — not a re-run
of the same test hoping for a different draw).

## Two lasting improvements kept from this work

Independent of the rejected candidates, two real, durable additions to
this codebase's testing infrastructure came out of Phase 4 and stay:

1. **The Newey-West HAC confidence-interval fix** (`_shared`-style pure
   logic duplicated into both `nearterm-signal-backtest` and
   `mediumterm-signal-backtest` per this codebase's existing Deno/
   Vitest-split convention) — corrects a real blind spot the naive
   Wilson interval had for any overlapping-window backtest design.
   Includes the double-scaling bug caught and fixed while building it
   (`r1()` already converts fraction→percentage; the code was also
   pre-multiplying by 100, producing CIs like `[1018.9, 2849]` before
   the fix). Available for any future backtest on this codebase's
   overlapping-window pattern, not single-use.
2. **`mediumterm-signal-backtest` itself** — the first harness in this
   repo that actually tests the medium-term forward-signal composite's
   (`MEDTERM_I`) own directional hit rate, resolving the Phase 0/4
   finding that none of the four pre-existing harnesses could do this.
   Parameterized by horizon and CPI target (headline/core), reusable
   for any future medium-term candidate test.

## Two deferred items — logged, NOT built now

1. **Real Retail Sales: pre-registered high-inflation-only test.**
   Scott's reasoning: the case for this swap was never "predicts
   better on average" — it's that the nominal series is specifically
   biased when inflation is high, and a full-history backtest is
   mostly low-inflation years, so it couldn't show that effect even if
   real. **If revisited**: score only months where CPI YoY was above
   3%, at ONE horizon fixed in advance before running, run once — no
   browsing multiple horizons after seeing results (the exact
   discipline this phase's own Case-Shiller finding shows is
   necessary). Not urgent — it's a live no-op today (2.385% real
   still clears the >1% "up" threshold, same vote as nominal).
2. **Forward-signal hysteresis/persistence rule — a separate future
   spec.** Scott's reasoning: Case-Shiller's only consistent effect
   across the entire robustness grid was fewer flips/year — a
   smoothing side-effect of averaging in a slow-moving series, not
   predictive content. If whipsaw/flips on the forward signal actually
   matter (recent near-term back-and-forth suggests they might), the
   right fix is a buffer/persistence rule applied directly to the
   forward signal itself — the same approach already used for the 20%
   debt-service hysteresis gate in the debt-metrics-integrity v2 spec
   — not indirectly, by adding a slow-moving variable that happens to
   reduce flips as a side effect of its own sluggishness. Not scoped
   or built here; a separate spec if Scott wants to pursue it.

## Phases 1-3: unaffected, confirmed

Nothing about Phases 1-3's deploy status changes. The ~20 new Tier A/B
FRED indicators (Phase 1), ISM Prices Paid + GSCPI (Phase 2), and the
three Paradigm cross-references (Phase 3) all stay live as **display-
only context** on `/macro`, exactly as they were before this phase —
they were never wired into the regime score, and Phase 4's rejection
means they never will be via any of these seven candidates. Quick
sanity check (not a full re-verification): confirmed no code in this
phase touched `NEARTERM_G`/`NEARTERM_I`/`MEDTERM_G`/`MEDTERM_I`/
`fetch-macro-data`'s `INDICATORS` array — every edit this phase lived
entirely inside the two standalone backtest tools.

## Spec closed

**Growth & Inflation Indicator Gaps spec (Phases 0-4): CLOSED.**
Phases 0-3 shipped as approved (indicators live, display-only). Phase
4 ran its full course (candidate definition → backtest → robustness
follow-up) and correctly rejected every candidate — a valid, intended
outcome of the process, not a shortfall. Two durable testing-
infrastructure improvements and two logged-for-later items are the
phase's lasting output beyond the rejections themselves.

---

# Live-site fixes (Scott, 2026-11-20): Buffett Indicator, auction staleness, ISM New Orders retirement

Three issues Scott found live. All three built, tested, committed — held for deploy approval per the standing gate. Item 1 is treated with the same seriousness as a regime-score change (it touches Paradigm C's actual composite, not just a display card).

## 1. "S&P 500 / GDP" → real Buffett Indicator (Market Cap / GDP)

**Root cause, confirmed by direct FRED calls, not assumed**: NOT a units bug. SP500 (~7,176, confirmed live) is a dimensionless index level; GDP ($33,010bn, confirmed live) is a real dollar figure. Scaling GDP to trillions makes the ratio worse (217x), not better — there is no units fix. The real problem: an index level can never be comparable to the real Buffett Indicator (total market cap / GDP, both in $) regardless of scaling, because it isn't denominated in dollars at all.

**Real fix found, not just a rename**: `BOGZ1LM893064105Q` ("All Sectors; Corporate Equities; Asset, Market Value Levels," Fed Z.1) confirmed to exist via a direct FRED call — $123,687,233M ($123.69tn) as of Q2 2026, genuinely dollar-denominated. This is the standard practitioner substitute for the Buffett Indicator's original Wilshire 5000 numerator when Wilshire data is unavailable (same substitution category as the existing WILL5000PRFC-discontinued note already in this codebase).

**Surprising finding, flagged plainly rather than silently accepted**: the resulting ratio is ~358-380% today, well above the ~2.0-2.3x Scott's reference sheet expected. Checked the series' own 10-year history directly (2016-2026): it was genuinely 1.9-2.4x in 2016-2019 (matching that expectation) and has trended up since, hitting new highs in 2024-2026 — this is a real, legitimate reading of an elevated market, not a bug. Logged for Scott's own judgment, not overridden.

**Bridging** (`_shared/z1Bridge.ts`, pure, tested — 9 tests): `bridgeQuarterlyByMarketChange(z1ObsDate, z1Value, marketObs, asOfDate)` scales the most recent real Z.1 print forward by the S&P 500's own % change since that print's quarter-end. For a historical point evaluated AT its own quarter-end, the bridge factor is exactly 1 by construction (not a special case — the same formula, applied retroactively). A real implementation bug was caught and fixed before shipping: the Z.1 series is in millions, GDP in billions — dividing them directly without a ×1000 conversion would have been off by exactly 1000x (verified by hand against the real numbers before writing the fix).

**Design choice, logged**: the historical backfill stays at the real quarterly-release cadence (one point per actual Z.1 print, trivially bridged) rather than daily-bridging every historical date — this preserves Paradigm C's z-score trailing-window statistical character exactly as before (same ~40-point quarterly sample over 10 years, not a 2,500-point daily one). Only ONE extra point is appended per `update-big-cycle-paradigm-metrics` run: TODAY, real-bridged by the actual S&P move since the last release — this is what makes the card update daily/live, dated by calendar day (not quarter-start), so each day's run adds a new row rather than overwriting.

**Paradigm C composite — the critical number, before/after**:
- Before: valuation_proxy z-score 2.2615, Paradigm C composite **1.4089** ("Active")
- After (hand-computed from the real bridged value, 3.5853 ≈ 358.5%, against the new 10-year trailing window mean=2.6875/stddev=0.4484): valuation_proxy z-score **2.0022**, Paradigm C composite **1.3224** ("Active" — same label)
- Paradigm C remains the dominant paradigm either way (B=-0.1968, D=-0.9843, both far behind in both scenarios).
- **Consumer grep** (explicit, not assumed): only `update-big-cycle-paradigm-metrics` (writes it) and `components/FiscalParadigmSection.jsx` (displays it, confirmed read-only/no gates) touch Paradigm C's composite. A third hit (`update-big-cycle-metrics`) only reads **Paradigm A**, unrelated. No trip-wire or other scoring path is affected.

**Rename**: `macro_indicators` and `macro_snapshots` renamed "S&P 500 / GDP (\"Buffett Indicator\" proxy)" → "Market Cap / GDP (Buffett Indicator)" (a FK from macro_snapshots→macro_indicators.name required an insert-new/repoint/delete-old sequence, not a plain two-table rename — logged since it's a reusable pattern). Repo-wide grep confirmed zero remaining references outside historical spec/decisions-log text (left untouched, by convention) and an explanatory code comment that names the old framing on purpose. Fixed one real stale reference: `tests/paradigmXrefDefinitions.test.ts` still searched for the old name — updated.

**Status bands** (uncalibrated, logged): `<120% healthy · 120-180% watch · >180% danger`. Today's real reading (~358%) reads **danger**.

**Backfill**: `update-big-cycle-paradigm-metrics`'s own full-history recompute (already runs this way every day) backfills `big_cycle_paradigm_raw_series` under the new definition automatically on next deploy+run. Added a new opt-in `?backfillParadigmXref=<name>` endpoint on `fetch-macro-data` to backfill `macro_snapshots` from that already-computed table (no FRED re-fetch, no offset-walk math — deliberately trivial-CPU, the lesson from the Phase 1 backfill-crash incident). Only one real snapshot row existed before this (today's, under the broken definition) — it gets overwritten by the backfill, so there is no mixed-definition history left in the series.

## 2. Auction staleness — root cause corrected, real fix built

**New finding, correcting the prior investigation**: Fiscal Data's own API genuinely has nothing past 2026-10-22 (confirmed again). But a direct check of **TreasuryDirect's** TA_WS API found real results Fiscal Data is missing: a 10-Year Note auctioned 2026-11-10 (CUSIP 91282CRX1) and a 30-Year Bond auctioned 2026-11-12 (CUSIP 912810UY2) — both with full results (bid-to-cover 2.46, high yield 5.020%, etc.), confirmed live. **This means the prior conclusion ("Treasury's whole calendar went dark") was wrong** — Treasury kept auctioning on schedule; it's specifically Fiscal Data's feed that stopped reflecting reality. TreasuryDirect has been current all along.

**Fix built**: `_shared/treasuryDirectAuctions.ts` (pure, tested — 5 tests, using the real confirmed record for CUSIP 91282CRX1) maps TreasuryDirect's raw fields to the exact same row shape `ingest-auction-results` already writes (same $bn scale, same share-pct/dispersion formulas — a second real source, not a parallel definition). `ingest-auction-results` now attempts this fallback **only when the 35-day staleness guard would otherwise fire** (not a second primary source queried every day) — fetches TreasuryDirect's `/auctioned` endpoint (confirmed: ignores a cusip filter and just returns its ~250 most recent securities across all types with full detail, spanning well over a year — one call, no pagination needed), filters to Note/Bond with a 10Y/30Y tenor, upserts, then re-checks the guard with the refreshed data. A fallback failure never masks the original staleness error.

**`source` column** added to `treasury_auction_results` (migration: `ALTER TABLE ... ADD COLUMN source text NOT NULL DEFAULT 'fiscal_data'`), backfilling every existing row as `'fiscal_data'`. New Fiscal Data rows are tagged `'fiscal_data'`; new TreasuryDirect fallback rows are tagged `'treasurydirect'`.

**Backfill result**: checked both sources directly for the Oct 22-today gap before building anything. There is no 10Y/30Y auction missing between Oct 8 and Nov 10/12 in EITHER source — the real auction calendar simply hadn't produced a new one yet when the 35-day guard first fired; Nov 10/12 are genuinely the next ones. Once deployed, the fallback will pick these two up automatically on its next run (not run yet — held for deploy approval).

**Staleness UI fix**: confirmed the problem — the only existing signal was a quiet `text-paper-dim/70 text-[10px]` "data as of" subtitle, with the card's own status BADGE still showing a normal healthy/watch/danger read computed from stale data. Added a `staleByDataAsOf()` check (same 35-day threshold as the ingest guard) to both `supabase_bid_to_cover` and `supabase_indirect_bidder`, overriding the badge itself to a new, bold `stale` status (`text-loss`/`bg-loss/20`/`border-loss/50` — deliberately more saturated than `danger`'s existing style, distinct from `watch`'s milder amber) when the feed is actually stale. This reads at a glance now, not just in a subtitle someone has to notice.

## 3. ISM New Orders orphan — retired

Re-confirmed, unchanged from the Phase 2 finding: `data_source: "manual"`, frozen since 2026-06-19, zero real consumers (the only reference anywhere in the repo was the dead `?? indicators.find(...)` fallback in `app/macro/page.jsx`'s `QuadrantCard`, whose own comment already documented it as dead code). Zero `macro_snapshots` history existed for this name (nothing to preserve). Removed the `macro_indicators` row and the dead fallback line. Grep after removal: zero remaining references anywhere in the repo.

## Build status

All three committed. 892/892 tests pass (14 new: 9 `z1Bridge`, 5 `treasuryDirectAuctions`). `next build` clean. Held for deploy approval — nothing deployed yet. Item 1 in particular needs Scott's explicit sign-off given it's a real Paradigm C score change, not cosmetic.

---

# TIPS contamination fix + Buffett Indicator refinement (Scott, 2026-11-20)

## Task 1: TIPS contamination — real scope, measured before fixing

**Root cause confirmed, not assumed**: both Fiscal Data (`inflation_index_security`) and TreasuryDirect (`inflationProtected`) have always had a real, reliable TIPS field — it was simply never requested. `auctionTenor.ts`'s own prior comment ("security_type IN ('Note','Bond') keeps TIPS separate") was checked against a live record and found **definitively wrong**: TIPS use the exact same `security_type` values as nominal securities. Confirmed directly via a live TA_WS call for CUSIP 91282CRE3: `inflationProtected: "Yes"`, `securityDescription: "9-Year 8-Month TIPS"`.

**The Nov 19, 2026 auction check, specifically**: confirmed TIPS. My own earlier report characterizing it as a real nominal auction was looking at contaminated data — corrected.

**Real scope, measured directly against the full history** (not assumed to be "recent" or "edge case"):
- **143 of 550 rows (26.0%)** ever tagged `original_tenor IN ('10Y','30Y')` are genuine TIPS, across **51 distinct CUSIPs**, spanning **2010-01-11 through 2026-11-19 — the entire history**, not just "from 2024 on" as the term-string pattern alone would have suggested.
- Term-string pattern matching alone is provably unreliable in EITHER direction: "9-Year 8/10-Month" is used by both nominal 10Y reopenings AND TIPS reopenings in different years — confirmed via the real CUSIP 91282CRE3 example (pure term matching would classify it correctly as "10Y" tenor, but can't distinguish nominal from TIPS).
- Confirmed Scott's second named CUSIP (`912810US5`) is in the real TIPS set too.
- **Newest true nominal dates, confirmed exactly against Scott's expectation**: 10Y = **2026-11-10** (CUSIP 91282CRX1, bid-to-cover **2.46**); 30Y = **2026-11-12** (CUSIP 912810UY2, bid-to-cover **2.36**).

**Retroactive impact on v1-v3's work — measured, not assumed**: rebuilt the committed v2 Phase 0 regression fixture (`tests/fixtures/indirect-bidder-auction-history-2026-11-17.json`, 185 rows) with its 51 TIPS rows removed (27.6% of that specific fixture — consistent with the overall rate) and recomputed the SAME real functions (`evalAuctionDemandDeterioration`, `computeIndirectBidderFullSeries`) against both versions:

| | Contaminated (185 rows) | Corrected (134 rows) |
|---|---|---|
| Latest reading | 57.55% | **52.57%** |
| Trailing-2yr mean | 56.83 | 53.66 |
| Trailing-2yr stdev | 2.02 | 2.35 |
| Window reading count | 12 | 8 |
| Full-history z-score | +1.16 | **+0.86** |
| Card/classifier status | healthy | healthy (unchanged) |
| Trip-wire armed? | false | **false (unchanged)** |

**Answer to "does this warrant revisiting v1-v3's conclusions": the qualitative conclusions do NOT change** (trip-wire stays disarmed, card status stays "healthy" either way, today) — **but the actual displayed number was wrong by a real ~5 percentage points** for as long as this bug was live, and the z-score shifted from +1.16 to +0.86 (both comfortably above the -1 watch threshold, so no near-miss). This is reported as a real, measured finding, not a reassurance — the magnitude of the number was wrong even though the conclusion happened to survive it.

**Fix, built and tested:**
- `inflation_indexed boolean NOT NULL DEFAULT false` added to `treasury_auction_results`, backfilled against the real, verified 51-CUSIP ground truth (143 rows set `true`).
- Both ingest paths populate it from each feed's real field: Fiscal Data's `inflation_index_security` (added to the `FIELDS` request, which it always supported) and TreasuryDirect's `inflationProtected` (`_shared/treasuryDirectAuctions.ts`).
- **Every consumer fixed** (full grep, 7 call sites across 5 files): `ingest-auction-results` (`newest10y30yAuctionDate`), `_shared/indirectBidder.ts` (`cleanRows`, the one shared filter every downstream snapshot/full-series/trip-wire call routes through), `compute-gauge7`, `update-big-cycle-metrics` (2 sites), `fetch-macro-data` (`supabase_bid_to_cover`, `supabase_indirect_bidder`, and a previously-unlisted 3rd site — the "indirect bidder share below 50%" live notification trigger, which could have false-fired on a TIPS auction's structurally different demand composition).
- `auctionTenor.ts`'s misleading comment corrected in place (both the false "security_type excludes TIPS" claim and the false "no TIPS rows exist in this repo's data" claim, which was never re-verified after being written).
- **Test added**: a TIPS reopening sharing the real CUSIP shape (`security_type: "Note"`, matching term patterns a nominal reopening also uses) is proven never selected as the latest nominal 10Y — both in `tests/treasuryDirectAuctions.test.ts` (mapping-level) and `tests/indirectBidder.test.ts` (consumer-level, replacing an old test that asserted exclusion via a fictional `security_type: "TIPS"` value that never occurs in real data).

## Task 2: Buffett Indicator refinement

- **Backfill extended to 1952+**: `BOGZ1LM893064105Q`'s real history starts 1945 (annual until 1952, genuinely quarterly from 1952-01-01), matching GDP's own quarterly coverage (starts 1947). Bounded the Z.1 fetch to `observation_start=1952-01-01` specifically — bridging a pre-1952 ANNUAL point with the quarterly-cadence `quarterEndDate` math would misalign it, so those 6 years are excluded rather than silently mishandled, exactly matching Scott's own "1952+" instruction.
- **Percentile-of-own-history status bands** (`_shared/percentileStatus.ts`, pure, tested — 8 tests): `<50th percentile = healthy, 50-85th = watch, >85th = danger`, replacing the fixed `<120%/120-180%/>180%` bands. Computed against the metric's full stored history (not a 10-year window) via a new `usePercentileStatus` indicator flag, scoped to this one indicator only (Corporate Profits/GDI and Trade/GDP keep their existing neutral styling, unaffected). The percentile itself is shown on the card (not just the resulting color) per the explicit instruction.
- **Relabeled** "Market Cap / GDP (Buffett Indicator)" → **"Z.1 all-equity / GDP"**, in both the Macro card (`macro_indicators`/`macro_snapshots`, migration) and the Paradigm framework's own label (`_shared/paradigmMetrics.ts` + `lib/paradigmMetrics.js`, kept in sync). Repo-wide grep confirms zero remaining references to the old name outside an explanatory code comment that names it on purpose. Description text explicitly says this does NOT match other public Buffett Indicator calculations (e.g. Wilshire-5000-based), rather than leaving that caveat buried in a tooltip.

## Build status

All committed. 902/902 tests pass (8 new this round: `percentileStatus`, plus the TIPS-detection additions to `treasuryDirectAuctions`/`indirectBidder`). `next build` clean. Held for deploy approval — nothing deployed. The `macro_snapshots` backfill for the 1952+ history and the renamed/percentile-banded indicator will run via the existing `?backfillParadigmXref=` endpoint once `fetch-macro-data` and `update-big-cycle-paradigm-metrics` are actually deployed — not run yet.

---

# Third auction bug: indirect/dealer share denominator (Scott, 2026-11-20)

## Root cause, confirmed

`indirect_share_pct`/`dealer_share_pct` divided by `total_accepted_bn`, which includes SOMA add-ons and noncompetitive bids — amounts that were never competed for. The correct denominator is the sum of the three COMPETITIVE bidder categories themselves (`indirect + direct + primary_dealer`). Checked `_shared/indirectBidder.ts` before assuming: it only READS the stored `indirect_share_pct` column (via `AuctionRow`/`windowOf`/`avgOfWindow`) — it never computes its own share, so no fix was needed there, only in the two places that actually compute and store the percentage.

## Fix, validated before trusting it

Fixed both ingest paths (`ingest-auction-results/index.ts`'s Fiscal Data row-builder, `_shared/treasuryDirectAuctions.ts`'s `mapTreasuryDirectRecord`) to divide by `indirect + direct + dealer` instead of `total_accepted`.

**Validated directly against Scott's two published-result checks before backfilling anything:**
- 2026-11-10 10Y: corrected formula gives **61.39%** (expected ~61.4%) ✓
- 2026-10-07 10Y: corrected formula gives **80.34%** (expected ~80.4%) ✓

Both landed almost exactly — confirmed the fix, not a coincidence (the real stored dollar amounts for both auctions were used directly, no synthetic data).

## Backfill — what was actually available, checked rather than assumed

5,788 total rows; 5,783 have all three competitive-category columns populated. The 5 missing rows (`2026-10-19/20/21/22` — three Bills, one 5-Year Note, one 20-Year Bond reopening) have NULL across `indirect_accepted_bn`/`direct_accepted_bn`/`primary_dealer_accepted_bn`/`total_accepted_bn` alike (an unrelated prior gap, not something this fix could repair) — none are tagged 10Y/30Y nominal, so they don't touch the card/trip-wire's consumer queries at all. Backfilled the other 5,783 rows' `indirect_share_pct`/`dealer_share_pct` via a direct SQL `UPDATE` using the stored per-row dollar columns (no re-fetch needed).

## Downstream recompute — full three-stage retroactive-impact chain

Rebuilt the (already TIPS-corrected, from this morning) regression fixture with the corrected share formula too, and recomputed the real `evalAuctionDemandDeterioration`/`computeIndirectBidderFullSeries` functions at each stage:

| Stage | latest | mean2y | sd2y | windowN | z-score | status | armed |
|---|---|---|---|---|---|---|---|
| Original (TIPS + wrong denominator) | 57.55% | 56.83 | 2.02 | 12 | +1.16 | healthy | false |
| TIPS fixed only (this morning) | 52.57% | 53.66 | 2.35 | 8 | +0.86 | healthy | false |
| **Both fixed (final)** | **66.70%** | 65.93 | 0.61 | 8 | +0.92 | healthy | false |

The denominator fix alone moved "latest" up ~14pp (52.57%→66.70% — removing SOMA/noncompetitive from the denominator always *increases* the computed competitive share for the same numerator) and cut `sd2y` sharply (2.02→0.61 — the old formula's SOMA-add-on size was itself a source of noise the new formula doesn't have). **Across the full chain, the displayed number swung by double digits (57.55%→66.70%), but the qualitative conclusion never changed at any stage: status "healthy," trip-wire disarmed, z-score comfortably positive and nowhere near the -1/-1.5/-2 thresholds.**

**Live card, old (currently cached, stale, reflects neither fix) vs. new (computed from the live corrected data, what it will read once `fetch-macro-data` is redeployed and re-run):**
- Old cached: 67.51%, z=+1.59, status healthy
- New (once deployed): **70.79%**, z=+1.20, status healthy, armed false — unchanged conclusion, different number, consistent with the fixture-based chain above.

## Test added (the specific case Scott named)

`tests/treasuryDirectAuctions.test.ts`: a synthetic record holds the three competitive categories fixed and varies ONLY a large SOMA-style add-on baked into `grandTotalParAwarded` (+15bn) — proves `indirect_share_pct` is completely unchanged by the add-on, and explicitly proves the OLD formula *would* have moved (computing what the old buggy result would have been and asserting the new result does NOT match it) — confirming the fix fixes something real, not just that the new formula looks right on paper.

## Build status

Committed. All tests pass (new SOMA-invariance test + corrected fixture/regression numbers). Held for deploy approval — nothing deployed. Both the `inflation_indexed` migration (this morning) and the `indirect_share_pct`/`dealer_share_pct` backfill (this fix) have already been applied directly to the live database (data corrections, not code deploys) — only the edge function CODE changes (both ingest paths, and `fetch-macro-data`/`update-big-cycle-metrics`/`compute-gauge7`'s consumer queries from this morning) remain undeployed.

---

# PPI series switch: PPIACO -> PPIFIS (Scott, 2026-11-28)

High-stakes directive: replace the live "PPI (YoY)" indicator's underlying series (currently FRED `PPIACO`, all-commodities, NSA) with `PPIFIS` (FRED, SA, the real headline "PPI Final Demand" aggregate). Hard rule for this whole piece of work, repeated by Scott because it matters: **no change to any live regime output, portfolio target/tilt, or the war-game's currently-active model version until Scott explicitly approves the Step 4 shadow-comparison report.** Steps 1-3 below are new, parallel, additive-only infrastructure. Step 5 (wiring PPIFIS into the live composite, the war-game v3.1-live work) is explicitly NOT started and waits for a separate go-ahead.

Builds directly on this same spec's own earlier finding (`Inflation's early-warning layer is thin... That leaves PPI and oil to carry the near-term inflation read`) and on the Task 4 PPI-consumer audit (not logged in this file — that audit was reported directly to the coordinator, not written here, since it was framed as "report only" at the time and predates this directive).

## Correction surfaced before any building: `WPSFD49207` is not "PPI Final Demand"

Scott's instruction named `WPSFD49207` as the pre-2010 backfill series for the spliced history. Confirmed via FRED's own series pages (title + `fredgraph.csv` date range, not assumed from training data):
- `WPSFD49207`'s real FRED title is **"Producer Price Index by Commodity: Final Demand: Finished Goods"** — a sub-component, not the headline aggregate. Real history: **April 1947 to present** (confirmed via `fredgraph.csv`'s first/last rows), SA.
- The actual headline "PPI Final Demand" aggregate (what BLS press-releases and financial media report each month) is **`PPIFIS`** — "Producer Price Index by Commodity: Final Demand," SA, real history **November 2009 to present** (confirmed via FRED's own tag-search page).
- Scott's instruction already named `PPIFIS` as the new live series separately from `WPSFD49207` as the splice backfill, so this is consistent with what was actually asked — logged here only because the two series names are easy to conflate (both say "Final Demand") and the Task 4 report had flagged this exact ambiguity before this directive resolved it explicitly.

## Step 1 — series and history (committed)

- **New, additive `macro_indicators` rows** in `fetch-macro-data/index.ts` (sort_order 406/407, appended after the existing "PPI (YoY)" row, which is byte-for-byte unchanged): "PPI Final Demand (SA)" (`PPIFIS`) and "PPI All Commodities (legacy)" (`PPIACO`, a duplicate ingest of the same series the live row already uses). Both ride the existing generic `yoy_monthly_with_3m` indicator-processing path — no new case branch, no change to how any existing row is processed.
  - **Judgment call, flagged rather than silently decided**: Scott's phrasing ("keep the existing PPIACO ingest running under a new display name") could be read as *renaming* the live "PPI (YoY)" row. Read literally that would break every name-keyed consumer (`lib/simulatorKeys.js`, `get-regime-analysis`, `scenarioBaselineLogic.js`, `daily-brief`, the war-game table) — a live-behavior change, forbidden by the hard rule above. Resolved it as the strictly-additive reading instead: the original "PPI (YoY)" row is untouched; "PPI All Commodities (legacy)" is a NEW row, seeded under what will eventually become its permanent name once (if) Step 5 repoints "PPI (YoY)" to PPIFIS-spliced. Worth Scott's explicit confirmation before Step 5, not before Steps 1-3.
- **New table `ppi_final_demand_spliced_history`** (`period_date` PK, `yoy_pct`, `index_value`, `splice_source` check-constrained to `'ppifis'|'wpsfd49207'`). RLS enabled + `ppi_final_demand_spliced_history_read` policy (`for select to authenticated using (true)`) in the same migration, per CLAUDE.md. `scripts/check-rls.sql`-equivalent query confirmed 0 rows after applying.
- **New edge function `ingest-ppi-final-demand-splice`**: fetches `PPIFIS` and `WPSFD49207` from FRED, computes YoY by exact year-ago date match (same gap-safe pattern as `get-ppi-history`'s own `yoy()`), splices at **2010-11-01** (PPIFIS's base is Nov 2009 — Nov 2010 is its first point with a real trailing-12-month YoY; `WPSFD49207` covers every month before that), stamps `splice_source` per row. Not on any cron — run once manually to populate real data for Steps 2 and 4. Deployed with `verify_jwt = false` (manual research tool, same convention as `ingest-gscpi`).
  - **Run result**: 943 rows, 1948-04-01 to 2026-10-01. Splice boundary checked by hand: Sep 2010 (WPSFD, 3.80%) → Oct 2010 (WPSFD, 4.19%) → Nov 2010 (PPIFIS, 2.59%) → Dec 2010 (PPIFIS, 2.79%) — a real step at the splice (expected, different series/weighting/seasonal-adjustment), not a data bug; no discontinuity beyond that one expected step.

## Step 2 — threshold recalibration by percentile (report only, nothing wired in, committed)

Method: for each current hardcoded PPI threshold, find what percentile that value represents within PPIACO's OWN 2010-today distribution (the relevant variable — level YoY% for the statusFn/macro-page bands, 3-month point-change-of-YoY "pp3m" for the near-term composite's vote threshold), then report the value at that SAME percentile of PPIFIS-spliced's 2010-today distribution. `scripts/ppi-threshold-recalibration.py`, pure/offline, inputs fixtured at `scripts/fixtures/ppi-threshold-recalibration/` (`ppiaco_raw.csv` — PPIACO raw monthly levels via FRED's own `fredgraph.csv` export, confirmed first/last rows 1913-01 / 2026-10; `ppi_spliced_yoy.json` — a dump of `ppi_final_demand_spliced_history`, the table Step 1 populated). Nothing here changes any live constant — this only prints a report.

PPIACO's own 2010-2026 range (n=202 months): YoY -9.42% to +22.69%; pp3m -9.54pp to +14.71pp. PPIFIS-spliced's range over the identical window: YoY -1.53% to +11.59%; pp3m -3.68pp to +6.98pp — concretely confirms the Task 4 prediction that the final-demand series is structurally narrower/smoother than all-commodities.

| Spot | Old value | Percentile of PPIACO's own 2010-2026 history | New value (PPIFIS-spliced, same percentile) |
|---|---|---|---|
| `statusFn` healthy/watch boundary (`fetch-macro-data`) | 0 | 33.66% | **1.67** |
| `statusFn` watch/danger boundary (`fetch-macro-data`) | 3 | 58.42% | **2.69** |
| `app/macro/page.jsx` color band (same two numbers as `statusFn` — not a separately-calibrated value, see Task 4) | 0 / 3 | 33.66% / 58.42% | **1.67** / **2.69** |
| `statusFn` danger threshold | 6 | 75.25% | **3.44** |
| Near-term composite vote threshold, down (`lib/simulatorKeys.js` / `fetch-macro-data` NEARTERM_I / `get-regime-analysis` NEARTERM_I — triplicated, see Step 3) | -1.0pp | 30.20% | **-0.47pp** |
| Near-term composite vote threshold, up (same 3 files) | +1.0pp | 58.91% | **+0.36pp** |

Not wired into any live constant — these are the Step 2 deliverable itself (report), pending Scott's review alongside the rest of this work.

## Step 3 — de-duplicate the triplicated near-term PPI weight/threshold (committed)

Correction on the stated precedent: Scott's instruction described this as "the same two-copy pattern already used for the regime dead bands" — no such dead-band shared-module/drift-test pair actually exists in this repo (`GROWTH_MIN_GAP`/`CPI_MIN_GAP` are independently hand-copied across `lib/*.js` and at least 4 Deno functions, with zero drift test — the "quadruplicated-logic convention" `fetch-macro-data`'s own comments openly acknowledge). The REAL precedent for a genuine "one Deno shared module + one client lib copy + a drift test" pair is `_shared/regimeWeights.ts` / `lib/simulatorKeys.js`'s own weight-set copy / `tests/regimeWeightVariants.test.ts` — this step mirrors that one instead, structurally identical.

- **New `supabase/functions/_shared/nearTermPpiSignal.ts`**: `NEARTERM_PPI_WEIGHT = 0.20`, `NEARTERM_PPI_PP3M_THRESHOLD = 1.0`. Imported by BOTH `fetch-macro-data`'s `NEARTERM_I` and `get-regime-analysis`'s `NEARTERM_I` — these two Deno copies are now genuinely one shared source, not just "kept in sync manually."
- **New `lib/nearTermPpiSignal.js`**: same two constants, client copy (a Deno module can't be imported into a Next.js bundle — same reason `regimeWeights.ts` has a lib-side twin). `lib/simulatorKeys.js`'s `NEARTERM_INFL_SIGNALS` PPI entry now references these instead of inlining `0.20`/`1.0` literals.
- **Net result**: 3 independent hand-copies → 2 synced copies (1 client, 1 Deno — the two Deno copies genuinely collapsed into one real shared module, not just numerically matching).
- **NOT touched**: `nearterm-signal-backtest`'s own inline PPI entry. That tool's explicit, pre-existing convention is "exact port, zero `_shared` imports" specifically so a backtest's historical numbers can never silently shift if production code changes later — importing the shared constant there would violate that invariant, not fix a duplication. Logged as a deliberate exclusion, not an oversight.
- **Drift test**: `tests/nearTermPpiSignalDrift.test.ts`, 16 tests, same structural pattern as `tests/regimeWeightVariants.test.ts`. Three parts: (1) the two runtime copies' constants are `===`; (2) both constants equal production's pre-refactor literal values (`0.20`/`1.0`) — this is the actual "byte-identical to today's triplicated version" proof, since a pure constant-extraction refactor's only real risk is a typo during the extraction; (3) `lib/simulatorKeys.js`'s PPI entry's `vote()` function is swept across 11 representative pp3m values straddling the ±1.0 boundary and checked against the exact pre-refactor inline formula's output.
  - The two Deno files (`fetch-macro-data`/`get-regime-analysis`) can't be imported directly into vitest — both have module-scope `Deno.env.get(...)!` calls that throw under Node (same reason `lib/data/scenarioBaselineLogic.js` exists as a pure split-out file, confirmed earlier this session). Their half of the drift test is therefore a **static source check**: regex-confirms each file's `NEARTERM_I` PPI line now references the shared constants (not a reintroduced hardcoded `0.20`/`1.0` literal), and that the `_shared/nearTermPpiSignal.ts` import line is present.
- **Full suite**: 67 files / 1082 tests (was 66/1066 before this session's Phase 6c + this Step 3 — +1 file/+16 tests is exactly this new drift test; everything else held steady, confirming no regression).
- Deployed both `fetch-macro-data` and `get-regime-analysis` via the local Supabase CLI (clean deploy on both — confirms the new shared-module import resolves correctly in the real Deno bundler, not just locally). This is the one place in Step 3 where live-running CODE changed — but the change is a pure constant-extraction with values proven identical by the drift test above, so the composite's actual output is unchanged (0.20 weight, ±1.0pp threshold, same as before this refactor).

## Step 4 — shadow comparison (committed; this is the report Scott is waiting on)

Reused `nearterm-signal-backtest` directly rather than building new parallel infrastructure — added two new candidate baskets (`NEARTERM_I_CAND_PPIFIS_SERIES_ONLY`, `NEARTERM_I_CAND_PPIFIS_RECALIB`) using the exact same `Sig`/`scoreGroup`/`runInflation`/`candidateReport` machinery this tool already uses for its GSCPI and reweighted candidates — same pattern, not a new implementation. PPIFIS and WPSFD49207 are re-fetched fresh from FRED inside this function (not read from Step 1's `ppi_final_demand_spliced_history` table) so this backtest has zero dependency on that table ever having been populated or staying fresh — matches every other series in this tool, which all fetch fresh from FRED rather than reading a live app table.

**Two cuts, not one**, so the series-swap effect and the threshold-recalibration effect can be told apart:
- `seriesOnly`: PPIFIS-spliced series, but keeps today's live ±1.0pp threshold.
- `recalib`: PPIFIS-spliced series + Step 2's percentile-matched threshold (-0.47pp / +0.36pp). **This is the actual "new inputs" comparison Scott asked for.**

### Regime-key classification: exact source found, not assumed

Ported `fetch-macro-data`'s real `computeEdgeForwardPanel`'s `dir()`/quadrant logic for the near-term panel specifically — NOT the separate, older `fwd()` helper elsewhere in that same file that only backfills ancient `macro_regime_history` rows (different threshold, different sign-fallback behavior, feeds a different column; see Step 1/Task 4 notes). Confirmed: the near-term panel's dead band is `NEARTERM_THRESH = 0.15` (same constant `lib/simulatorKeys.js` already exports), with **no sign-fallback on neutral** — a neutral score is Persistence (null), never coin-flipped by sign. This tool's own pre-existing `callFor()` is already byte-identical to that real `dir()` function (same threshold, same null-on-neutral) — reused as-is. The growth side of the quadrant needed a MONTHLY-cadence score (production computes `nearTerm.forwardKey` every month; this tool's own `runGrowth` only evaluates quarterly, since its own GDP-outcome scoring is a quarterly-issue design) — added `growthCallMonthly()`, which calls the exact same `NEARTERM_G`/`scoreGroup`/`callFor` already used by `runGrowth`, just at monthly issue dates instead of quarterly ones. Not a new composite, a different invocation grain of the same one.

### Results (window 2000-01 to ~2026-06, n=318 months for regime-key pairing)

**Distribution check** confirms the Task 4 prediction quantitatively: PPIACO's own 2010-2026 pp3m range is -9.54pp to +14.71pp; PPIFIS-spliced's is -3.68pp to +6.98pp over the identical window — genuinely narrower/smoother, not just differently centered.

| Metric | seriesOnly (new series, old ±1.0 threshold) | recalib (new series, new -0.47/+0.36 threshold) | baseline (today, PPIACO + ±1.0) |
|---|---|---|---|
| Hit rate vs 3mo-ahead CPI | 25.7% (n=191) | 22.3% (n=233) | 22.5% (n=227) |
| Regime-key agreement with baseline | 79.9% (254/318) | 83.3% (265/318) | — |
| Flips/year | 4.64 | 4.60 | 4.30 (baseline, same window) |
| Months where PPI's own vote differs from baseline | 124 | 88 | — |
| Months where the inflation composite's overall call differs | 64 | 53 | — |
| Months where the full regime key differs | 42 | 29 | — |

**Neither cut improves the hit rate** — recalib (22.3%) is a statistical wash against baseline (22.5%) over the identical window; seriesOnly's 25.7% is on a smaller, differently-filtered n (the old ±1.0 threshold fires less often against the new series' narrower range, so fewer months clear the bar to count as a "real call" at all) and its Wilson CI (20.0-32.3%) overlaps baseline's (17.5-28.3%) heavily — not a real improvement, consistent with [[project_nearterm_signal_confidence_backtest]]'s existing finding that this composite is below-chance at every confidence level regardless of which inputs feed it.

**But the regime-key agreement numbers say the switch is NOT a no-op**: ~17-20% of the 318 historical months would have produced a different regime key under either cut — a material fraction, not a rounding error. 29-42 months out of 318 is a real, non-trivial change to what the near-term signal would have said, even though it doesn't make the signal more accurate.

**Today's value, both ways**: the backtest tool's own 3-months-ahead-outcome design caps its last fully-scorable month at 2026-06 (needs real future CPI to grade against) — reported both that cutoff AND the literal most-recent data point:
- At the backtest's cutoff (2026-06-01): PPIACO pp3m = +2.91 (vote +1) vs PPIFIS-spliced pp3m = +1.30 (vote +1 under BOTH the old ±1.0 threshold and the new recalibrated +0.36 threshold) — composite call "up" either way, regime key `null` either way (growth axis in Persistence that month).
- At the literal latest available month (2026-10-01, computed from the same fixtured series as Step 2): PPIACO pp3m = +4.22 (vote +1) vs PPIFIS-spliced pp3m = +1.68 (vote +1 under both the old and recalibrated thresholds). **Right now, the switch would not change the PPI vote** — both agree "inflationary momentum" — even though historically it would have disagreed ~1 month in 5-6.

### Portfolio impact: the honest finding is that no existing backtest measures this

`run-backtest` — this repo's one portfolio-performance backtest framework (CAGR/Sharpe/max-drawdown/Calmar) — reads `macro_regime_history.forward_key`/`forward_confidence` (confirmed by reading its own query). Those columns are written from the **MEDIUM-TERM** composite (`mediumTerm.forwardKey` in `fetch-macro-data`'s `computeEdgeFwdSignals`), not the near-term one. `MEDTERM_INFL_SIGNALS` has no PPI entry at all (confirmed by grep, already noted in the earlier Task 4 report). **Switching PPIACO→PPIFIS therefore has ZERO effect on `run-backtest`'s reported numbers — that framework never touches PPI.**

The real live mechanism by which the near-term composite's PPI weight reaches actual portfolios is `nearterm_signal_state` → `update-regime-portfolio-targets` (confirmed by grep) — a live confirmation-CLOCK state table (current state only), not a historical series anything in this repo replays for portfolio performance. There is no existing backtest of that pathway's dollarized returns to reuse, and building one would be new parallel infrastructure beyond "reuse the existing backtest" — not built here, flagged instead.

**Best available proxy, given what actually exists**: the call-sequence/regime-key changes reported above (regime-key agreement 80-83%, 29-42 months differing) are exactly the inputs `nearterm_signal_state`'s confirmation clock consumes — so a change there is the real leading indicator of portfolio impact, even without a dollarized Sharpe/CAGR number. If Scott wants an actual dollarized answer, that requires building a new backtest of `update-regime-portfolio-targets`' weight-set logic replayed against a historical near-term-forward-key sequence — a real, scoped follow-up, not attempted here.

### Minor note, not a rule violation

`nearterm-signal-backtest` was redeployed with `--no-verify-jwt` (it had no prior `config.toml` pin — that file's own scope is cron-invoked functions only, and this tool is explicitly "a research tool, not a shipped feature," manually curl'd). Every other manual research/ingest tool in this repo (`ingest-gscpi`, Step 1's `ingest-ppi-final-demand-splice`) is already `verify_jwt=false` by the same convention, so this aligns it rather than silently flipping something load-bearing — flagged here for Scott's awareness since no explicit instruction covered this function's auth setting either way.

## Build status (Steps 1-4 complete, Step 5 NOT started)

All 4 commits in place (`PPI series investigation Step 1/2/3/4`, each separately). Migration applied + RLS confirmed 0 rows. `ppi_final_demand_spliced_history` populated (943 rows). Full suite: 67 files / 1082 tests (unchanged since Step 3 — Step 4 only touched a Deno edge function, no vitest-covered code). `fetch-macro-data`, `get-regime-analysis`, `ingest-ppi-final-demand-splice`, and `nearterm-signal-backtest` all deployed and confirmed running (the latter invoked directly, output inspected above). **Nothing in Steps 1-4 changed any live regime output, portfolio target/tilt, or the war-game's active model version** — confirmed by construction (new additive rows/tables/functions in Steps 1/2/4; Step 3's only live-code change is a proven byte-identical constant extraction). Step 5 (wiring PPIFIS into the live composite, the war-game v3.1-live work) has not been started and awaits Scott's explicit go-ahead on this report.

---

# PPIFIS becomes the display series only (Scott, 2026-11-28)

Follow-up decision after reviewing Steps 1-4: switch the Macro page's headline PPI tile to display PPIFIS data, WITHOUT touching the near-term composite's actual numeric input in any way. The explicit hard rule: do not repoint the composite's own lookup — it must keep reading the "PPI (YoY)" row (PPIACO) by the exact same name-based lookup it already uses.

## Design, as specified, exactly as wired

- **"PPI (YoY)" `macro_indicators` row**: byte-for-byte untouched. `fred_series_id`/`series` still `PPIACO`. The near-term composite (`lib/simulatorKeys.js`, `fetch-macro-data`'s `NEARTERM_I`, `get-regime-analysis`'s `NEARTERM_I`, all three now reading the shared `NEARTERM_PPI_WEIGHT`/`NEARTERM_PPI_PP3M_THRESHOLD` constants from Step 3) and `lib/data/scenarioBaselineLogic.js`'s `ppi_yoy` war-game baseline mapping all still look this row up by the literal name `"PPI (YoY)"` — confirmed by not editing a single line of any of those files in this task.
- **"PPI Final Demand (SA)" row's `statusFn`**: recalibrated to Step 2's percentile-matched bands — `v >= 1.67 && v <= 2.69 ? "healthy" : v <= 3.44 ? "watch" : "danger"` (was the placeholder 0/3/6 copy from Step 1).
- **"PPI All Commodities (legacy)" row's `statusFn`**: unchanged (still the original 0/3/6 — same series/scale as before, no recalibration needed).
- **`app/macro/page.jsx` display wiring** (the only functional frontend change):
  - `MacroSummary`'s `ppi`/`prevPpi` now read `get("PPI Final Demand (SA)")`/`getPrev("PPI Final Demand (SA)")` (was `"PPI (YoY)"`). The Momentum Signals panel's PPI entry's `name` field (used only for the vintage/freshness lookup, not the visible `short: "PPI"` label) updated to match, so the freshness badge pulls from the right row.
  - New `HIDDEN_FROM_GRID_NAMES = ["PPI (YoY)"]`, same mechanism as the existing `SOVEREIGN_RISK_NAMES` filter, hides the raw composite-input row from the generic Layer-grid display (it's no longer meant to be its own visible tile).
  - The Layer grid gives "PPI Final Demand (SA)" a display-only name override (`{ ...ind, name: "PPI (YoY)" }`) so its card renders under the user-facing "PPI (YoY)" heading — `onClick`/`onSave` logic still keys off the real underlying `ind` (manual-edit writes still target the real PPIFIS row by its real id). "PPI All Commodities (legacy)" renders normally under its own real name, untouched.
  - **Judgment call on the full-history drawer, flagged rather than guessed silently**: the existing `PpiDrawer`/`get-ppi-history` full-history chart is 100% PPIACO-sourced (confirmed in Task 4) and already self-labels as such ("All Commodities · Monthly (FRED PPIACO)"). Repointing the new PPIFIS-backed headline tile to open that same drawer would show a user a chart that contradicts the tile's own number/label — a real inconsistency, not a cosmetic one. Resolved by keeping the drawer exclusively attached to the "PPI All Commodities (legacy)" tile (`onClick`/`currentValue` repointed to that row) and giving the new headline tile no drawer at all, rather than building a second, PPIFIS-sourced history chart (out of scope for a "display series" wiring task). The drawer's own 2 inline color-band spots (current-value header, historical table rows) are therefore left at their ORIGINAL 0/3 bands, unrecalibrated — correct, since they still only ever display PPIACO-scale numbers. If Scott wants a proper PPIFIS-history drill-down, that's a separate, explicitly-scoped follow-up.

## Regression proof (required, not just asserted)

Extended `tests/nearTermPpiSignalDrift.test.ts` (now 23 tests, was 16) with a new describe block proving the composite/baseline lookups are unchanged:
- `lib/simulatorKeys.js`'s `NEARTERM_INFL_SIGNALS` PPI entry's `name` field is still `"PPI (YoY)"` (distinct from its `label`, `"PPI Trend"`, which is just a display string).
- `lib/data/scenarioBaselineLogic.js`'s `MACRO_INDICATOR_MAP.ppi_yoy.name` is still `"PPI (YoY)"`.
- Both Deno files' `NEARTERM_I` PPI entry still key on the literal `name: "PPI (YoY)"` string (already covered by Step 3's own `SHARED_CONST_REFERENCE` regex, made explicit here).
- `fetch-macro-data`'s `"PPI (YoY)"` `macro_indicators` row config itself still has `fred_series_id: "PPIACO"` (a direct regex-extracted check against the row's own config, not just the composite's lookup key).
- Positive checks (the actual display switch happened): `app/macro/page.jsx`'s `MacroSummary` reads `"PPI Final Demand (SA)"`, the grid hides/relabels correctly, the drawer repoints to the legacy row.

`app/macro/page.jsx` (Next.js page component, module-scope hooks/Supabase usage) and the two Deno files can't be imported directly into vitest — same constraint as Step 3, so these are static source-text checks (`readFileSync` + exact-string/regex match against the committed source), not executed-code checks. Consistent with this file's own established convention for this exact limitation.

## Verification

- Full suite: 67 files / 1089 tests (was 1082 — +7 new tests, all in the extended drift-test file; nothing else changed).
- RLS: 0 rows (no new tables this task).
- Deployed `fetch-macro-data` via the local Supabase CLI, then manually triggered it once (`curl -X POST .../functions/v1/fetch-macro-data` with the anon-key bearer token, per `config.toml`'s `verify_jwt=true` pin for this function) rather than waiting for the 06:00 UTC cron. Confirmed via direct SQL: "PPI (YoY)" = 12.79% (danger, unchanged bands), "PPI All Commodities (legacy)" = 12.79% (danger, same series/bands, matches), "PPI Final Demand (SA)" = 6.524% (danger under the recalibrated 1.67/2.69/3.44 bands — correctly different scale, correctly still flagged "danger" since 6.52 is well above the new 3.44 danger threshold too).
- Browser-tested against the local dev server (production hasn't been pushed with this change yet) at `/macro`, logged in: headline "PPI (YoY)" tile shows 6.52%/DANGER with the PPIFIS description text, no drawer chevron. "PPI All Commodities (legacy)" tile shows 12.79%/DANGER with its own chevron; clicking it opens "PPI History / All Commodities · Monthly (FRED PPIACO)" showing 12.79% — correctly isolated, no scale mismatch. The Momentum Signals panel's "PPI" badge shows +6.5%/Oct 2026 (PPIFIS data and vintage, correctly paired). Confirmed separately at `/war-game`: the baseline table's "PPI (YoY)" row still shows 12.8% (PPIACO, unchanged) — direct proof the war-game baseline was not touched by this task.

## Build status

Both deliverables from this follow-up committed separately: the display-series wiring change, and (next) the scoping doc. Push held, same as every other PPI-work commit today — Scott/the coordinator will handle it after independent verification.
