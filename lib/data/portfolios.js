/**
 * lib/data/portfolios.js
 *
 * Loads the current user's portfolios + holdings (+ Bond Lens duration,
 * where classified) for the Scenario War-Game's Phase 4 portfolio-impact
 * panel. RLS already scopes portfolios/holdings/portfolio_holdings to their
 * owner and bond_instrument_meta to any authenticated read -- this module
 * just shapes the joined result for lib/portfolioImpact.js to consume.
 */

import { supabase } from "../supabase.js";

/**
 * Returns the user's portfolios, ordered per D-5 (All Weather / regime-driven
 * strategies first), each with its holdings (id, symbol, asset_type,
 * simulator_key, current_value) and a bondDurationByHoldingId map built from
 * bond_instrument_meta.effective_duration for any holding classified there.
 */
export async function loadPortfoliosWithHoldings() {
  const { data: portfolios, error: pErr } = await supabase
    .from("portfolios")
    .select("id, portfolio_name, strategy_framework")
    .order("portfolio_name", { ascending: true });
  if (pErr) throw new Error(`portfolios: ${pErr.message}`);
  if (!portfolios?.length) return [];

  const { data: links, error: lErr } = await supabase
    .from("portfolio_holdings")
    .select("portfolio_id, holding_id")
    .in("portfolio_id", portfolios.map((p) => p.id));
  if (lErr) throw new Error(`portfolio_holdings: ${lErr.message}`);

  const holdingIds = [...new Set((links ?? []).map((l) => l.holding_id))];
  const [{ data: holdingRows, error: hErr }, { data: bondMetaRows, error: bErr }] = await Promise.all([
    holdingIds.length
      ? supabase.from("holdings_valued").select("id, symbol, asset_type, simulator_key, current_value").in("id", holdingIds)
      : Promise.resolve({ data: [], error: null }),
    holdingIds.length
      ? supabase.from("bond_instrument_meta").select("holding_id, effective_duration, in_scope").in("holding_id", holdingIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (hErr) throw new Error(`holdings_valued: ${hErr.message}`);
  if (bErr) throw new Error(`bond_instrument_meta: ${bErr.message}`);

  const holdingsById = Object.fromEntries((holdingRows ?? []).map((h) => [h.id, h]));
  const bondDurationByHoldingId = Object.fromEntries(
    (bondMetaRows ?? [])
      .filter((m) => m.in_scope && m.effective_duration != null)
      .map((m) => [m.holding_id, Number(m.effective_duration)])
  );

  const holdingIdsByPortfolio = {};
  for (const link of links ?? []) {
    (holdingIdsByPortfolio[link.portfolio_id] ??= []).push(link.holding_id);
  }

  // D-5: All Weather / regime-driven portfolios listed first.
  const sorted = [...portfolios].sort((a, b) => {
    const aFirst = a.strategy_framework === "regime_driven" ? 0 : 1;
    const bFirst = b.strategy_framework === "regime_driven" ? 0 : 1;
    if (aFirst !== bFirst) return aFirst - bFirst;
    return a.portfolio_name.localeCompare(b.portfolio_name);
  });

  return sorted.map((p) => ({
    id: p.id,
    name: p.portfolio_name,
    strategyFramework: p.strategy_framework,
    holdings: (holdingIdsByPortfolio[p.id] ?? [])
      .map((hid) => holdingsById[hid])
      .filter(Boolean),
    bondDurationByHoldingId,
  }));
}
