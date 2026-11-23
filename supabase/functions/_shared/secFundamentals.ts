// Ported from scripts/backfill/lib/sec.mjs + scripts/backfill/lib/fundamentalsCore.mjs
// for the monthly scr-fundamentals-monthly edge function (Phase 2 of
// docs/specs/rule-breaker-rule-based-universe.md). Logic is UNCHANGED from
// the Node scripts -- same tag definitions (including the
// RevenueFromContractWithCustomerIncludingAssessedTax fallback added
// during Phase 1), same point-in-time dedup/derivation rules -- only the
// fetch source differs: those scripts call SEC's per-concept
// companyconcept API (~26 requests/company) or read a local
// companyfacts.zip; this fetches SEC's per-company companyfacts JSON
// directly (https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json),
// ONE request per company, which both scripts' own comments note is why
// neither of them could run as a cron job in the first place (one needs
// shell+local-disk for the zip, the other is too slow at >6,000-company
// scale for SEC's rate limit). Keep this file's derivation logic in sync
// with fundamentalsCore.mjs/sec.mjs by hand if either changes -- there is
// no good way to share one file between a Deno edge function and a Node
// script in this repo.

export const SEC_UA = { "User-Agent": "Ratiobo research (ratiobo.com)", "Accept": "application/json" };

const DAY = 86400000;

export function padCik(cikStr: string): string {
  return String(cikStr).padStart(10, "0");
}

export function nearestCalQuarterEnd(d: string): string {
  const t = Date.parse(d);
  const y = parseInt(d.slice(0, 4));
  const cands = [`${y - 1}-12-31`, `${y}-03-31`, `${y}-06-30`, `${y}-09-30`, `${y}-12-31`];
  return cands.reduce((best, c) => (Math.abs(Date.parse(c) - t) < Math.abs(Date.parse(best) - t) ? c : best));
}

interface RawUnit { end?: string; start?: string; val?: unknown; filed?: unknown; form?: unknown }
export interface Entry { start: string | null; end: string; val: number; filed: string; form: string }

export function filterUnitsEntries(units: RawUnit[] | undefined | null, kind: "duration" | "instant"): Entry[] | null {
  if (!units) return null;
  if (kind === "instant") {
    return units
      .filter((u) => u.end && typeof u.val === "number" && /^10-[QK]/.test(String(u.form)))
      .map((u) => ({ start: null, end: String(u.end), val: Number(u.val), filed: String(u.filed), form: String(u.form) }));
  }
  return units
    .filter((u) => u.start && u.end && typeof u.val === "number" && /^10-[QK]/.test(String(u.form)))
    .map((u) => ({ start: String(u.start), end: String(u.end), val: Number(u.val), filed: String(u.filed), form: String(u.form) }));
}

export function dedupeInstant(entries: Entry[]) {
  const earliest = new Map<string, Entry>();
  for (const e of entries) {
    const cur = earliest.get(e.end);
    if (!cur || e.filed < cur.filed) earliest.set(e.end, e);
  }
  return [...earliest.values()].sort((a, b) => a.end.localeCompare(b.end));
}

interface Quarter { period_end: string; value: number; derived: boolean; tag: string; filed: string }

export function deriveQuarters(entries: Entry[], tag: string): Quarter[] {
  const earliest = new Map<string, Entry>();
  for (const e of entries) {
    const k = `${e.start}|${e.end}`;
    const cur = earliest.get(k);
    if (!cur || e.filed < cur.filed) earliest.set(k, e);
  }
  const all = [...earliest.values()];
  const dur = (e: Entry) => (Date.parse(e.end) - Date.parse(e.start as string)) / DAY;
  const out = new Map<string, Quarter>();
  for (const e of all) {
    const d = dur(e);
    if (d >= 80 && d <= 100) out.set(e.end, { period_end: e.end, value: e.val, derived: false, tag, filed: e.filed });
  }
  const byStart = new Map<string, Entry[]>();
  for (const e of all) {
    if (dur(e) > 100 && dur(e) < 380) {
      const arr = byStart.get(e.start as string) ?? [];
      arr.push(e);
      byStart.set(e.start as string, arr);
    }
  }
  for (const [start, arr] of byStart) {
    const q1 = all.find((e) => e.start === start && dur(e) >= 80 && dur(e) <= 100);
    const chain = [...(q1 ? [q1] : []), ...arr].sort((a, b) => a.end.localeCompare(b.end));
    for (let i = 1; i < chain.length; i++) {
      const gap = (Date.parse(chain[i].end) - Date.parse(chain[i - 1].end)) / DAY;
      if (gap < 80 || gap > 100) continue;
      const existing = out.get(chain[i].end);
      if (existing && !existing.derived) continue;
      const fa = chain[i].filed, fb = chain[i - 1].filed;
      out.set(chain[i].end, {
        period_end: chain[i].end,
        value: chain[i].val - chain[i - 1].val,
        derived: true,
        tag,
        filed: fa > fb ? fa : fb,
      });
    }
  }
  return [...out.values()].sort((a, b) => a.period_end.localeCompare(b.period_end));
}

interface MetricDef { tags: string[]; unit: string; namespace?: string }

export const DURATION_METRICS: Record<string, MetricDef> = {
  revenue: { tags: ["RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax", "Revenues", "SalesRevenueNet"], unit: "USD" },
  gross_profit: { tags: ["GrossProfit"], unit: "USD" },
  operating_income: { tags: ["OperatingIncomeLoss"], unit: "USD" },
  net_income: { tags: ["NetIncomeLoss", "ProfitLoss"], unit: "USD" },
  eps_diluted: { tags: ["EarningsPerShareDiluted"], unit: "USD/shares" },
  shares_diluted: { tags: ["WeightedAverageNumberOfDilutedSharesOutstanding"], unit: "shares" },
  operating_cash_flow: { tags: ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"], unit: "USD" },
  capex: { tags: ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"], unit: "USD" },
  depreciation_amortization: { tags: ["DepreciationDepletionAndAmortization", "DepreciationAmortizationAndAccretionNet", "Depreciation"], unit: "USD" },
  income_tax_expense: { tags: ["IncomeTaxExpenseBenefit"], unit: "USD" },
  pretax_income: { tags: ["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest", "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments"], unit: "USD" },
  stock_based_compensation: { tags: ["ShareBasedCompensation"], unit: "USD" },
  research_development: { tags: ["ResearchAndDevelopmentExpense"], unit: "USD" },
};

export const INSTANT_METRICS: Record<string, MetricDef> = {
  total_assets: { tags: ["Assets"], unit: "USD" },
  total_liabilities: { tags: ["Liabilities"], unit: "USD" },
  stockholders_equity: { tags: ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"], unit: "USD" },
  cash_and_equivalents: { tags: ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"], unit: "USD" },
  total_debt: { tags: ["DebtLongtermAndShorttermCombinedAmount", "LongTermDebt"], unit: "USD" },
  shares_outstanding: { tags: ["EntityCommonStockSharesOutstanding"], unit: "shares", namespace: "dei" },
  // goodwill, added for Phase 2's acquisition_driven flag (docs/specs/
  // rule-breaker-rule-based-universe.md) -- not present in the Node
  // scripts' DURATION_METRICS/INSTANT_METRICS yet; only read here.
  goodwill: { tags: ["Goodwill"], unit: "USD" },
  // short_term_investments, added alongside goodwill for the
  // acquisition_driven backup signal's cash-excluded asset growth
  // calc (rb_build_candidate_universe subtracts cash + this from
  // total_assets). Not backfilled historically yet -- coalesced to 0
  // in the SQL until a monthly ingest populates it for a given company.
  short_term_investments: { tags: ["ShortTermInvestments", "AvailableForSaleSecuritiesCurrent", "MarketableSecuritiesCurrent"], unit: "USD" },
};

const GROSS_PROFIT_FALLBACK_INPUT = { tags: ["CostOfGoodsAndServicesSold", "CostOfRevenue", "CostOfServices"], unit: "USD", kind: "duration" as const };
const DEBT_NONCURRENT_FALLBACK_INPUT = { tags: ["LongTermDebtNoncurrent"], unit: "USD", kind: "instant" as const };
const DEBT_CURRENT_FALLBACK_INPUT = { tags: ["LongTermDebtCurrent"], unit: "USD", kind: "instant" as const };

export const ALL_METRICS = { ...DURATION_METRICS, ...INSTANT_METRICS };

export interface FundamentalRow {
  company_id: string; metric: string; period_end: string; cal_quarter_end: string;
  value: number; unit: string; derived: boolean; xbrl_tag: string; filed_date: string; form: string | null;
}

function toRow(companyId: string, metric: string, unit: string, periodEnd: string, value: number, derived: boolean, tag: string, filed: string): FundamentalRow {
  return { company_id: companyId, metric, period_end: periodEnd, cal_quarter_end: nearestCalQuarterEnd(periodEnd), value, unit, derived, xbrl_tag: tag, filed_date: filed, form: null };
}

export type FetchTagEntries = (tag: string, opts: { unit: string; kind: "duration" | "instant"; namespace?: string }) => Promise<Entry[] | null>;

async function fetchMerged(fetchTagEntries: FetchTagEntries, tags: string[], opts: { unit: string; kind: "duration" | "instant"; namespace?: string }) {
  const raw = new Map<string, Entry & { tag: string }>();
  for (const tag of tags) {
    let entries: Entry[] | null;
    try {
      entries = await fetchTagEntries(tag, opts);
    } catch {
      entries = null;
    }
    for (const e of entries ?? []) {
      const key = opts.kind === "instant" ? e.end : `${e.start}|${e.end}`;
      const cur = raw.get(key);
      if (!cur || (cur.tag === tag && e.filed < cur.filed)) raw.set(key, { ...e, tag });
    }
  }
  return [...raw.values()];
}

export async function buildFundamentalsForCompany(companyId: string, fetchTagEntries: FetchTagEntries): Promise<FundamentalRow[]> {
  const rows: FundamentalRow[] = [];
  const byMetricQuarters: Record<string, Map<string, { value: number; filed: string }>> = {};

  for (const [metric, def] of Object.entries(DURATION_METRICS)) {
    const merged = await fetchMerged(fetchTagEntries, def.tags, { unit: def.unit, kind: "duration" });
    const tagOf = new Map(merged.map((e) => [e.end, e.tag]));
    const quarters = deriveQuarters(merged, metric);
    const qMap = new Map<string, { value: number; filed: string }>();
    for (const q of quarters) {
      rows.push(toRow(companyId, metric, def.unit, q.period_end, q.value, q.derived, tagOf.get(q.period_end) ?? q.tag, q.filed));
      qMap.set(q.period_end, { value: q.value, filed: q.filed });
    }
    byMetricQuarters[metric] = qMap;
  }

  const byMetricInstant: Record<string, Map<string, { value: number; filed: string }>> = {};

  for (const [metric, def] of Object.entries(INSTANT_METRICS)) {
    const merged = await fetchMerged(fetchTagEntries, def.tags, { unit: def.unit, kind: "instant", namespace: def.namespace });
    const tagOf = new Map(merged.map((e) => [e.end, e.tag]));
    const deduped = dedupeInstant(merged);
    const iMap = new Map<string, { value: number; filed: string }>();
    for (const e of deduped) {
      rows.push(toRow(companyId, metric, def.unit, e.end, e.val, false, tagOf.get(e.end) ?? "merged", e.filed));
      iMap.set(e.end, { value: e.val, filed: e.filed });
    }
    byMetricInstant[metric] = iMap;
  }

  const directLiabilitiesEnds = new Set(rows.filter((r) => r.metric === "total_liabilities").map((r) => r.period_end));
  const assetsMap = byMetricInstant.total_assets;
  const equityMap = byMetricInstant.stockholders_equity;
  if (assetsMap && equityMap) {
    for (const [end, assetsE] of assetsMap) {
      if (directLiabilitiesEnds.has(end)) continue;
      const equityE = equityMap.get(end);
      if (!equityE) continue;
      const filed = assetsE.filed > equityE.filed ? assetsE.filed : equityE.filed;
      rows.push(toRow(companyId, "total_liabilities", "USD", end, assetsE.value - equityE.value, true, "derived:assets-equity", filed));
    }
  }

  const directGrossProfitEnds = new Set(rows.filter((r) => r.metric === "gross_profit").map((r) => r.period_end));
  const revenueMap = byMetricQuarters.revenue;
  if (revenueMap) {
    const costMerged = await fetchMerged(fetchTagEntries, GROSS_PROFIT_FALLBACK_INPUT.tags, GROSS_PROFIT_FALLBACK_INPUT);
    const costQuarters = deriveQuarters(costMerged, "cost_of_revenue");
    const costMap = new Map(costQuarters.map((q) => [q.period_end, { value: q.value, filed: q.filed }]));
    for (const [periodEnd, revQ] of revenueMap) {
      if (directGrossProfitEnds.has(periodEnd)) continue;
      const costQ = costMap.get(periodEnd);
      if (!costQ) continue;
      const filed = revQ.filed > costQ.filed ? revQ.filed : costQ.filed;
      rows.push(toRow(companyId, "gross_profit", "USD", periodEnd, revQ.value - costQ.value, true, "derived:revenue-cost", filed));
    }
  }

  const directDebtEnds = new Set(rows.filter((r) => r.metric === "total_debt").map((r) => r.period_end));
  const noncurrentMerged = await fetchMerged(fetchTagEntries, DEBT_NONCURRENT_FALLBACK_INPUT.tags, DEBT_NONCURRENT_FALLBACK_INPUT);
  const currentMerged = await fetchMerged(fetchTagEntries, DEBT_CURRENT_FALLBACK_INPUT.tags, DEBT_CURRENT_FALLBACK_INPUT);
  const noncurrentByEnd = new Map(dedupeInstant(noncurrentMerged).map((e) => [e.end, e]));
  const currentByEnd = new Map(dedupeInstant(currentMerged).map((e) => [e.end, e]));
  for (const end of new Set([...noncurrentByEnd.keys(), ...currentByEnd.keys()])) {
    if (directDebtEnds.has(end)) continue;
    const nc = noncurrentByEnd.get(end);
    const cur = currentByEnd.get(end);
    if (nc && cur) {
      const filed = nc.filed > cur.filed ? nc.filed : cur.filed;
      rows.push(toRow(companyId, "total_debt", "USD", end, nc.val + cur.val, true, "derived:noncurrent+current", filed));
    } else if (nc) {
      rows.push(toRow(companyId, "total_debt", "USD", end, nc.val, true, "LongTermDebtNoncurrent", nc.filed));
    } else if (cur) {
      rows.push(toRow(companyId, "total_debt", "USD", end, cur.val, true, "LongTermDebtCurrent", cur.filed));
    }
  }

  const hasAnyDebtRow = rows.some((r) => r.metric === "total_debt");
  if (!hasAnyDebtRow && assetsMap) {
    for (const [end, assetsE] of assetsMap) {
      rows.push(toRow(companyId, "total_debt", "USD", end, 0, true, "derived:zero-inferred", assetsE.filed));
    }
  }

  const ocf = byMetricQuarters.operating_cash_flow;
  const capex = byMetricQuarters.capex;
  if (ocf && capex) {
    for (const [periodEnd, ocfQ] of ocf) {
      const capexQ = capex.get(periodEnd);
      if (!capexQ) continue;
      const filed = ocfQ.filed > capexQ.filed ? ocfQ.filed : capexQ.filed;
      rows.push(toRow(companyId, "free_cash_flow", "USD", periodEnd, ocfQ.value - capexQ.value, true, "derived:ocf-capex", filed));
    }
  }

  const operatingIncome = byMetricQuarters.operating_income;
  const depAmort = byMetricQuarters.depreciation_amortization;
  if (operatingIncome && depAmort) {
    for (const [periodEnd, oiQ] of operatingIncome) {
      const daQ = depAmort.get(periodEnd);
      if (!daQ) continue;
      const filed = oiQ.filed > daQ.filed ? oiQ.filed : daQ.filed;
      rows.push(toRow(companyId, "ebitda", "USD", periodEnd, oiQ.value + daQ.value, true, "derived:operating_income+D&A", filed));
    }
  }

  const incomeTaxExpense = byMetricQuarters.income_tax_expense;
  const pretaxIncome = byMetricQuarters.pretax_income;
  if (incomeTaxExpense && pretaxIncome) {
    for (const [periodEnd, taxQ] of incomeTaxExpense) {
      const preQ = pretaxIncome.get(periodEnd);
      if (!preQ || preQ.value === 0) continue;
      const filed = taxQ.filed > preQ.filed ? taxQ.filed : preQ.filed;
      rows.push(toRow(companyId, "effective_tax_rate", "ratio", periodEnd, taxQ.value / preQ.value, true, "derived:tax_expense/pretax_income", filed));
    }
  }

  return rows;
}

// One HTTP request per company (SEC's per-CIK companyfacts JSON) instead
// of ~26 per-concept requests -- the only way a 6,000+-company universe
// fits in a cron-invokable edge function at all. Returns a fetcher
// closure matching FetchTagEntries, backed by the parsed JSON already in
// memory (no further network calls per tag).
export function makeFetchTagEntries(companyFacts: unknown): FetchTagEntries {
  return async (tag, opts) => {
    const facts = (companyFacts as { facts?: Record<string, Record<string, { units?: Record<string, RawUnit[]> }>> })?.facts;
    const taxonomy = facts?.[opts.namespace ?? "us-gaap"];
    return filterUnitsEntries(taxonomy?.[tag]?.units?.[opts.unit], opts.kind);
  };
}

export async function fetchCompanyFacts(cik: string): Promise<unknown | null> {
  const res = await fetch(`https://data.sec.gov/api/xbrl/companyfacts/CIK${padCik(cik)}.json`, { headers: SEC_UA });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`SEC companyfacts ${cik}: HTTP ${res.status}`);
  return res.json();
}
