import assert from "node:assert/strict";
import { normalizeTeamName, computeTeamSimilarity, findBestFixtureMatch } from "./team-matcher";
import { parseSelectionTarget, resolveSportyBetMarketOutcome } from "./sportybet-markets";
import { SportyBetProvider } from "./sportybet-provider";
import { BetCodesService, BetSelection } from "./bet-codes-service";

class MemoryCache {
  private map = new Map<string, { value: any; expiresAt: number }>();
  async get<T>(key: string): Promise<T | null> {
    const entry = this.map.get(key);
    if (!entry || Date.now() > entry.expiresAt) return null;
    return entry.value as T;
  }
  async set<T>(key: string, value: T, ttlSeconds = 300): Promise<void> {
    this.map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
}

async function runTests() {
  console.log("Running SportyBet booking code generator tests...");

  // 1. Team normalization & fuzzy matching
  assert.equal(normalizeTeamName("Man Utd"), "manchester united");
  assert.equal(normalizeTeamName("Manchester United FC"), "manchester united");
  assert.equal(normalizeTeamName("Atlético de Madrid"), "atletico madrid");
  assert.ok(computeTeamSimilarity("Man Utd", "Manchester United FC") >= 0.99);
  assert.ok(computeTeamSimilarity("Brighton", "Brighton & Hove Albion") >= 0.84);
  assert.ok(computeTeamSimilarity("Arsenal", "Chelsea") < 0.4);

  const candidates = [
    {
      eventId: "sr:match:1001",
      homeTeamName: "Manchester United FC",
      awayTeamName: "Arsenal FC",
      estimateStartTime: Date.parse("2026-12-15T19:45:00Z"),
    },
    {
      eventId: "sr:match:1002",
      homeTeamName: "Manchester United FC",
      awayTeamName: "Chelsea FC",
      estimateStartTime: Date.parse("2026-12-15T20:00:00Z"),
    },
  ];

  const matched = findBestFixtureMatch(
    { homeTeam: "Man Utd", awayTeam: "Arsenal", kickoffUtc: "2026-12-15T19:45:00Z" },
    candidates
  );
  assert.equal(matched?.candidate.eventId, "sr:match:1001");

  const wrongAway = findBestFixtureMatch(
    { homeTeam: "Man Utd", awayTeam: "Liverpool" },
    candidates
  );
  assert.equal(wrongAway, null);

  // 2. Market parsing & outcome resolution
  const t1x2 = parseSelectionTarget("Match Result (1X2)", "1");
  assert.equal(t1x2?.kind, "1x2");
  const tOu = parseSelectionTarget("Over 2.5", "Over 2.5");
  assert.deepEqual(tOu, { kind: "over_under", direction: "over", line: "2.5", marketIds: ["18"], label: "Over 2.5" });
  const tBtts = parseSelectionTarget("Both Teams to Score", "GG");
  assert.deepEqual(tBtts, { kind: "btts", answer: "yes", marketIds: ["29"], label: "GG/NG - Yes" });
  const tDc = parseSelectionTarget("Double Chance", "1X");
  assert.deepEqual(tDc, { kind: "double_chance", side: "1X", marketIds: ["10"], label: "1X" });

  const sampleMarkets = [
    {
      id: "1",
      desc: "1X2",
      status: 0,
      outcomes: [
        { id: "1", desc: "Home", odds: "1.95", isActive: 1 },
        { id: "2", desc: "Draw", odds: "3.50", isActive: 1 },
        { id: "3", desc: "Away", odds: "3.90", isActive: 1 },
      ],
    },
    {
      id: "18",
      desc: "Over/Under",
      specifier: "total=2.5",
      status: 0,
      outcomes: [
        { id: "12", desc: "Over 2.5", odds: "1.78", isActive: 1 },
        { id: "13", desc: "Under 2.5", odds: "2.05", isActive: 1 },
      ],
    },
    {
      id: "29",
      desc: "GG/NG",
      status: 0,
      outcomes: [
        { id: "74", desc: "Yes", odds: "1.72", isActive: 1 },
        { id: "76", desc: "No", odds: "2.10", isActive: 1 },
      ],
    },
  ];

  const r1 = resolveSportyBetMarketOutcome(sampleMarkets, t1x2!);
  assert.equal(r1?.outcomeId, "1");
  assert.equal(r1?.odds, 1.95);

  const rOu = resolveSportyBetMarketOutcome(sampleMarkets, tOu!);
  assert.equal(rOu?.specifier, "total=2.5");
  assert.equal(rOu?.outcomeId, "12");
  assert.equal(rOu?.odds, 1.78);

  const rBtts = resolveSportyBetMarketOutcome(sampleMarkets, tBtts!);
  assert.equal(rBtts?.outcomeId, "74");
  assert.equal(rBtts?.odds, 1.72);

  // 3. End-to-end SportyBetProvider + BetCodesService test with mocked fetch
  let shareRequestBody: any = null;
  const mockFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/factsCenter/pcUpcomingEvents")) {
      return new Response(
        JSON.stringify({
          bizCode: 10000,
          data: {
            totalNum: 2,
            tournaments: [
              {
                name: "Premier League",
                categoryName: "England",
                events: [
                  {
                    eventId: "sr:match:1001",
                    homeTeamName: "Manchester United FC",
                    awayTeamName: "Arsenal FC",
                    estimateStartTime: Date.parse("2026-12-15T19:45:00Z"),
                    markets: sampleMarkets,
                  },
                  {
                    eventId: "sr:match:2002",
                    homeTeamName: "FC Barcelona",
                    awayTeamName: "Atletico de Madrid",
                    estimateStartTime: Date.parse("2026-12-15T20:00:00Z"),
                    markets: [sampleMarkets[0]], // lacks Over/Under in summary, tests single-event fallback
                  },
                ],
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.includes("/factsCenter/event?")) {
      return new Response(
        JSON.stringify({
          bizCode: 10000,
          data: {
            eventId: "sr:match:2002",
            markets: sampleMarkets,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.includes("/orders/share")) {
      shareRequestBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          bizCode: 10000,
          message: "Success",
          data: { shareCode: "BC94KX" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("Not Found", { status: 404 });
  };

  const provider = new SportyBetProvider({ fetchFn: mockFetch }, new MemoryCache());
  BetCodesService.setSportyBetProvider(provider);

  const selections: BetSelection[] = [
    {
      homeTeam: "Man Utd",
      awayTeam: "Arsenal",
      kickoffUtc: "2026-12-15T19:45:00Z",
      market: "Match Result (1X2)",
      pick: "1",
      odds: 1.9,
    },
    {
      homeTeam: "Barcelona",
      awayTeam: "Atl. Madrid",
      kickoffUtc: "2026-12-15T20:00:00Z",
      market: "Over 2.5",
      pick: "Over 2.5",
      odds: 1.75,
    },
    {
      homeTeam: "Unknown Youth FC",
      awayTeam: "Mystery Rovers",
      market: "1X2",
      pick: "1",
      odds: 1.5,
    },
  ];

  const genResult = await BetCodesService.generateOrConvert({
    targetBookmaker: "sportybet",
    selections,
  });

  assert.equal(genResult.success, true);
  assert.equal(genResult.provider, "direct_sync");
  assert.equal(genResult.bookingCode, "BC94KX");
  assert.equal(genResult.matchedLegs?.length, 2);
  assert.equal(genResult.unmatchedLegs?.length, 1);
  assert.equal(genResult.bookieOdds, 3.47); // 1.95 * 1.78 = 3.471 -> 3.47
  assert.equal(shareRequestBody?.selections?.length, 2);
  assert.equal(shareRequestBody?.selections?.[1]?.specifier, "total=2.5");

  // 4. Graceful fallback when SportyBet is unreachable
  const failingProvider = new SportyBetProvider(
    {
      fetchFn: async () => {
        throw new Error("fetch failed");
      },
    },
    new MemoryCache()
  );
  BetCodesService.setSportyBetProvider(failingProvider);

  const fallbackRes = await BetCodesService.generateOrConvert({
    targetBookmaker: "sportybet",
    selections: [selections[0]],
  });
  assert.equal(fallbackRes.success, true);
  assert.equal(fallbackRes.bookingCode, null);
  assert.equal(fallbackRes.provider, "manual");
  assert.ok(fallbackRes.fallbackReason);

  // 5. Hybrid SportyBet -> Bet9ja fan-out when BETPADDI_API_KEY is configured
  const origKey = process.env.BETPADDI_API_KEY;
  const origBase = process.env.BETPADDI_BASE_URL;
  const origFetch = globalThis.fetch;
  try {
    process.env.BETPADDI_API_KEY = "test-betpaddi-key";
    process.env.BETPADDI_BASE_URL = "https://mock-betpaddi.local/api/v1";
    BetCodesService.setSportyBetProvider(
      new SportyBetProvider({ fetchFn: mockFetch }, new MemoryCache())
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("mock-betpaddi.local")) {
        return new Response(
          JSON.stringify({ data: { target: { booking_code: "B9J77Z" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const hybridRes = await BetCodesService.generateOrConvert({
      targetBookmaker: "bet9ja",
      selections: selections.slice(0, 2),
    });
    assert.equal(hybridRes.success, true);
    assert.equal(hybridRes.targetBookmaker, "bet9ja");
    assert.equal(hybridRes.bookingCode, "B9J77Z");
    assert.equal(hybridRes.matchedLegs?.length, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.BETPADDI_API_KEY;
    else process.env.BETPADDI_API_KEY = origKey;
    if (origBase === undefined) delete process.env.BETPADDI_BASE_URL;
    else process.env.BETPADDI_BASE_URL = origBase;
  }

  BetCodesService.setSportyBetProvider(null);
  console.log("ALL SPORTYBET BET-CODES TESTS PASSED!");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
