/**
 * SportyBet / Sportradar Market & Outcome Mapper
 * Maps JollofTips universal & standard markets onto SportyBet event markets & outcomes.
 */

export interface SportyBetOutcome {
  id: string;
  desc?: string;
  name?: string;
  odds?: string | number;
  isActive?: number;
  probability?: string;
}

export interface SportyBetMarket {
  id: string;
  marketId?: string;
  specifier?: string;
  desc?: string;
  name?: string;
  status?: number; // 0 = Active on SportyBet, 1 = Suspended, 2 = Deactivated, etc. (varies by feed)
  outcomes?: SportyBetOutcome[];
}

export type ParsedMarketTarget =
  | { kind: "1x2"; side: "1" | "X" | "2"; marketIds: string[]; label: string }
  | { kind: "double_chance"; side: "1X" | "X2" | "12"; marketIds: string[]; label: string }
  | { kind: "over_under"; direction: "over" | "under"; line: string; marketIds: string[]; label: string }
  | { kind: "btts"; answer: "yes" | "no"; marketIds: string[]; label: string }
  | { kind: "dnb"; side: "1" | "2"; marketIds: string[]; label: string };

export interface ResolvedSportyBetMarket {
  marketId: string;
  specifier: string;
  outcomeId: string;
  odds: number;
  marketDesc: string;
  outcomeDesc: string;
}

/**
 * Parses a JollofTips market + pick string into a canonical target definition.
 */
export function parseSelectionTarget(marketName: string, pick: string): ParsedMarketTarget | null {
  const m = (marketName || "").trim().toLowerCase();
  const p = (pick || "").trim().toLowerCase();

  // Explicit Over/Under check (either market or pick contains over/under + X.5)
  const ouMatch =
    p.match(/\b(over|under)\s*([0-9]+(?:\.[05])?)\b/i) ||
    m.match(/\b(over|under)\s*([0-9]+(?:\.[05])?)\b/i);

  if (ouMatch) {
    const direction = ouMatch[1].toLowerCase() as "over" | "under";
    const line = ouMatch[2].includes(".") ? ouMatch[2] : `${ouMatch[2]}.5`;
    return {
      kind: "over_under",
      direction,
      line,
      marketIds: ["18"],
      label: `${direction === "over" ? "Over" : "Under"} ${line}`,
    };
  }

  // Handle pick like "2.5" when market is Over/Under
  if ((m.includes("over") || m.includes("under")) && /^[0-9]+\.5$/.test(p)) {
    const direction: "over" | "under" = m.includes("under") ? "under" : "over";
    return {
      kind: "over_under",
      direction,
      line: p,
      marketIds: ["18"],
      label: `${direction === "over" ? "Over" : "Under"} ${p}`,
    };
  }

  // Draw No Bet (if explicitly requested)
  if (m.includes("draw no bet") || m.includes("dnb") || p.startsWith("dnb")) {
    if (p.includes("1") || p.includes("home")) {
      return { kind: "dnb", side: "1", marketIds: ["11"], label: "DNB 1" };
    }
    if (p.includes("2") || p.includes("away")) {
      return { kind: "dnb", side: "2", marketIds: ["11"], label: "DNB 2" };
    }
    return null;
  }

  // Both Teams to Score (GG / NG / BTTS Yes / BTTS No)
  if (
    m.includes("both") ||
    m.includes("btts") ||
    m.includes("gg") ||
    p.includes("btts") ||
    p === "gg" ||
    p === "ng"
  ) {
    if (p === "ng" || p.includes("no")) {
      return { kind: "btts", answer: "no", marketIds: ["29"], label: "GG/NG - No" };
    }
    return { kind: "btts", answer: "yes", marketIds: ["29"], label: "GG/NG - Yes" };
  }

  // Double Chance (1X, X2, 12)
  if (m.includes("double chance") || ["1x", "x2", "12", "1/x", "x/2", "1/2"].includes(p)) {
    const cleanDc = p.replace(/\//g, "").toUpperCase();
    if (cleanDc === "1X" || cleanDc.includes("home or draw")) {
      return { kind: "double_chance", side: "1X", marketIds: ["10"], label: "1X" };
    }
    if (cleanDc === "X2" || cleanDc.includes("draw or away")) {
      return { kind: "double_chance", side: "X2", marketIds: ["10"], label: "X2" };
    }
    if (cleanDc === "12" || cleanDc.includes("home or away")) {
      return { kind: "double_chance", side: "12", marketIds: ["10"], label: "12" };
    }
  }

  // 1X2 (Match Result)
  if (
    m.includes("1x2") ||
    m.includes("result") ||
    m.includes("winner") ||
    ["1", "x", "2", "home", "draw", "away"].includes(p)
  ) {
    if (p === "1" || p === "home" || p === "home win") {
      return { kind: "1x2", side: "1", marketIds: ["1"], label: "1" };
    }
    if (p === "x" || p === "draw") {
      return { kind: "1x2", side: "X", marketIds: ["1"], label: "X" };
    }
    if (p === "2" || p === "away" || p === "away win") {
      return { kind: "1x2", side: "2", marketIds: ["1"], label: "2" };
    }
  }

  return null;
}

/**
 * Checks whether a SportyBet market's specifier matches the target Over/Under line (e.g. "total=2.5").
 */
function matchesOverUnderSpecifier(market: SportyBetMarket, line: string): boolean {
  const spec = (market.specifier || "").toLowerCase();
  if (spec === `total=${line}` || spec.includes(`total=${line}`)) {
    return true;
  }
  const mDesc = (market.desc || market.name || "").toLowerCase();
  if (mDesc.includes(line) && !spec) {
    return true;
  }
  return false;
}

/**
 * Matches a specific outcome inside a SportyBet market by normalized description first,
 * falling back to Sportradar standard outcome IDs.
 */
function findOutcomeInMarket(
  market: SportyBetMarket,
  target: ParsedMarketTarget
): SportyBetOutcome | null {
  const outcomes = Array.isArray(market.outcomes) ? market.outcomes : [];
  if (outcomes.length === 0) return null;

  const activeOutcomes = outcomes.filter((o) => o.isActive !== 0);
  const pool = activeOutcomes.length > 0 ? activeOutcomes : outcomes;

  const getDesc = (o: SportyBetOutcome) =>
    (o.desc || o.name || "").trim().toLowerCase();

  if (target.kind === "1x2") {
    const expectedLabels =
      target.side === "1"
        ? ["home", "1"]
        : target.side === "X"
        ? ["draw", "x"]
        : ["away", "2"];
    const fallbackId = target.side === "1" ? "1" : target.side === "X" ? "2" : "3";

    return (
      pool.find((o) => expectedLabels.includes(getDesc(o))) ||
      pool.find((o) => String(o.id) === fallbackId) ||
      null
    );
  }

  if (target.kind === "double_chance") {
    const expectedLabels =
      target.side === "1X"
        ? ["1x", "home or draw", "1 or x"]
        : target.side === "X2"
        ? ["x2", "draw or away", "x or 2"]
        : ["12", "home or away", "1 or 2"];
    const fallbackId = target.side === "1X" ? "9" : target.side === "12" ? "10" : "11";

    return (
      pool.find((o) => expectedLabels.includes(getDesc(o))) ||
      pool.find((o) => String(o.id) === fallbackId) ||
      null
    );
  }

  if (target.kind === "over_under") {
    const dirWord = target.direction; // "over" | "under"
    const line = target.line;
    // Match "Over 2.5" or "Over" (when specifier holds total=2.5)
    const byText = pool.find((o) => {
      const d = getDesc(o);
      return (
        d === `${dirWord} ${line}` ||
        d === dirWord ||
        (d.includes(dirWord) && d.includes(line))
      );
    });
    if (byText) return byText;

    // Sportradar standard outcome IDs for market 18: 12 = Over, 13 = Under
    const fallbackId = dirWord === "over" ? "12" : "13";
    return pool.find((o) => String(o.id) === fallbackId) || null;
  }

  if (target.kind === "btts") {
    const expectedLabels =
      target.answer === "yes" ? ["yes", "gg", "y"] : ["no", "ng", "n"];
    const fallbackId = target.answer === "yes" ? "74" : "76";

    return (
      pool.find((o) => expectedLabels.includes(getDesc(o))) ||
      pool.find((o) => String(o.id) === fallbackId) ||
      null
    );
  }

  if (target.kind === "dnb") {
    const expectedLabels = target.side === "1" ? ["home", "1"] : ["away", "2"];
    const fallbackId = target.side === "1" ? "4" : "5";
    return (
      pool.find((o) => expectedLabels.includes(getDesc(o))) ||
      pool.find((o) => String(o.id) === fallbackId) ||
      null
    );
  }

  return null;
}

/**
 * Given a SportyBet event's markets array and a parsed target, finds the exact active market + outcome.
 */
export function resolveSportyBetMarketOutcome(
  markets: SportyBetMarket[],
  target: ParsedMarketTarget
): ResolvedSportyBetMarket | null {
  if (!Array.isArray(markets) || markets.length === 0) return null;

  const candidateMarkets = markets.filter((m) => {
    const mId = String(m.id || m.marketId || "");
    if (!target.marketIds.includes(mId)) return false;

    if (target.kind === "over_under") {
      return matchesOverUnderSpecifier(m, target.line);
    }

    // For non-specifier markets, prefer markets without specifiers (full-time)
    return !m.specifier || m.specifier === "";
  });

  // Prefer open/active markets (status 0 or undefined)
  const ordered = [
    ...candidateMarkets.filter((m) => m.status === 0 || m.status === undefined),
    ...candidateMarkets.filter((m) => m.status !== 0 && m.status !== undefined),
  ];

  for (const market of ordered) {
    const outcome = findOutcomeInMarket(market, target);
    if (!outcome) continue;

    const parsedOdds =
      typeof outcome.odds === "number"
        ? outcome.odds
        : parseFloat(String(outcome.odds || "0"));

    return {
      marketId: String(market.id || market.marketId),
      specifier: market.specifier || "",
      outcomeId: String(outcome.id),
      odds: Number.isFinite(parsedOdds) && parsedOdds > 1 ? parsedOdds : 1.0,
      marketDesc: market.desc || market.name || target.label,
      outcomeDesc: outcome.desc || outcome.name || target.label,
    };
  }

  return null;
}
