import { cacheService } from "../cache/cache-service";
import { BetSelection } from "./bet-codes-service";
import { findBestFixtureMatch, FixtureCandidate } from "./team-matcher";
import {
  parseSelectionTarget,
  resolveSportyBetMarketOutcome,
  SportyBetMarket,
} from "./sportybet-markets";

export interface SportyBetEvent extends FixtureCandidate {
  markets?: SportyBetMarket[];
  sportId?: string;
}

export interface MatchedLegReport {
  match: string;
  market: string;
  pick: string;
  sportybetMatch: string;
  sportybetEventId: string;
  sportybetOdds: number;
  matchScore: number;
}

export interface UnmatchedLegReport {
  match: string;
  market: string;
  pick: string;
  reason: string;
}

export interface SportyBetSlipGenerationResult {
  success: boolean;
  bookingCode: string | null;
  loadUrl: string;
  directWebUrl: string;
  matchedLegs: MatchedLegReport[];
  unmatchedLegs: UnmatchedLegReport[];
  totalBookieOdds: number;
  errorReason?: string;
}

export interface SportyBetProviderConfig {
  baseUrl?: string;
  country?: string;
  proxyUrl?: string;
  timeoutMs?: number;
  maxCatalogPages?: number;
  fetchFn?: typeof fetch;
}

interface CacheLike {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
}

const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-NG,en;q=0.9",
  ClientId: "web",
  OperId: "2",
  Platform: "web",
};

/**
 * Direct SportyBet NG integration:
 * 1. Fetches & caches upcoming football events from SportyBet factsCenter.
 * 2. Fuzzy-matches JollofTips selections to SportyBet event IDs & market outcomes.
 * 3. Calls SportyBet orders/share to generate a live booking code (shareCode).
 */
export class SportyBetProvider {
  private readonly baseUrl: string;
  private readonly country: string;
  private readonly proxyUrl: string;
  private readonly timeoutMs: number;
  private readonly maxCatalogPages: number;
  private readonly fetchFn: typeof fetch;
  private readonly cache: CacheLike;

  constructor(config: SportyBetProviderConfig = {}, cache: CacheLike = cacheService) {
    this.baseUrl = (config.baseUrl || process.env.SPORTYBET_BASE_URL || "https://www.sportybet.com").replace(/\/+$/, "");
    this.country = (config.country || process.env.SPORTYBET_COUNTRY || "ng").toLowerCase();
    this.proxyUrl = (config.proxyUrl || process.env.SPORTYBET_PROXY_URL || "").trim();
    this.timeoutMs = config.timeoutMs ?? 7000;
    this.maxCatalogPages = config.maxCatalogPages ?? 4;
    this.fetchFn = config.fetchFn || fetch;
    this.cache = cache;
  }

  public getDirectWebUrl(): string {
    return `${this.baseUrl}/${this.country}/`;
  }

  public getLoadUrl(bookingCode: string): string {
    return `${this.baseUrl}/${this.country}/m/sport/football?shareCode=${encodeURIComponent(bookingCode)}`;
  }

  private buildRequestUrl(path: string): string {
    const targetUrl = `${this.baseUrl}${path}`;
    if (!this.proxyUrl) return targetUrl;

    const sep = this.proxyUrl.includes("?") ? "&" : "?";
    return `${this.proxyUrl}${sep}url=${encodeURIComponent(targetUrl)}`;
  }

  private async requestJson<T = any>(
    path: string,
    init: { method?: "GET" | "POST"; body?: any } = {}
  ): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const url = this.buildRequestUrl(path);
      const headers: Record<string, string> = {
        ...DEFAULT_HEADERS,
        Referer: this.getDirectWebUrl(),
        Origin: this.baseUrl,
      };
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }

      const response = await this.fetchFn(url, {
        method: init.method || "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });

      const data = (await response.json().catch(() => null)) as T | null;
      return {
        ok: response.ok,
        status: response.status,
        data,
        error: response.ok ? undefined : `HTTP ${response.status}`,
      };
    } catch (err: any) {
      const code = err?.cause?.code || err?.name || "";
      return {
        ok: false,
        status: 0,
        data: null,
        error: code ? `${err.message} (${code})` : err?.message || "Network error",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Normalizes both tournament-grouped and flat SportyBet event responses into SportyBetEvent[].
   */
  private extractEventsFromPayload(payload: any): { events: SportyBetEvent[]; totalNum?: number } {
    const data = payload?.data;
    if (!data) return { events: [] };

    const rawEvents: any[] = [];
    if (Array.isArray(data.tournaments)) {
      for (const t of data.tournaments) {
        if (Array.isArray(t?.events)) {
          for (const ev of t.events) {
            rawEvents.push({
              ...ev,
              tournamentName: ev.tournamentName || t.name || t.tournamentName,
              categoryName: ev.categoryName || t.categoryName,
            });
          }
        }
      }
    }
    if (Array.isArray(data.events)) {
      rawEvents.push(...data.events);
    }

    const events: SportyBetEvent[] = [];
    for (const ev of rawEvents) {
      const eventId = String(ev?.eventId || ev?.id || "").trim();
      const homeTeamName = String(ev?.homeTeamName || ev?.homeTeam || "").trim();
      const awayTeamName = String(ev?.awayTeamName || ev?.awayTeam || "").trim();
      if (!eventId || !homeTeamName || !awayTeamName) continue;

      events.push({
        eventId,
        homeTeamName,
        awayTeamName,
        tournamentName: ev.tournamentName || ev.sport?.category?.tournament?.name,
        categoryName: ev.categoryName || ev.sport?.category?.name,
        estimateStartTime:
          typeof ev.estimateStartTime === "number" ? ev.estimateStartTime : undefined,
        markets: Array.isArray(ev.markets) ? ev.markets : undefined,
        sportId: ev.sportId || "sr:sport:1",
      });
    }

    const totalNum = typeof data.totalNum === "number" ? data.totalNum : undefined;
    return { events, totalNum };
  }

  /**
   * Fetches and caches upcoming football fixtures from SportyBet NG factsCenter.
   */
  public async getUpcomingEvents(): Promise<{ events: SportyBetEvent[]; error?: string }> {
    const cacheKey = `sportybet:upcoming:${this.country}`;
    const cached = await this.cache.get<SportyBetEvent[]>(cacheKey);
    if (cached && cached.length > 0) {
      return { events: cached };
    }

    const pageSize = 100;
    const allEvents: SportyBetEvent[] = [];
    const seenIds = new Set<string>();
    let lastError: string | undefined;

    for (let pageNum = 1; pageNum <= this.maxCatalogPages; pageNum++) {
      const path = `/api/${this.country}/factsCenter/pcUpcomingEvents?sportId=sr%3Asport%3A1&marketId=1%2C18%2C10%2C29&pageSize=${pageSize}&pageNum=${pageNum}`;
      const res = await this.requestJson<any>(path);

      if (!res.ok || !res.data) {
        lastError = res.error || "Failed to query SportyBet upcoming events";
        break;
      }

      const bizCode = res.data?.bizCode;
      if (bizCode !== undefined && bizCode !== 10000 && bizCode !== 0) {
        lastError = res.data?.message || `SportyBet bizCode ${bizCode}`;
        break;
      }

      const { events, totalNum } = this.extractEventsFromPayload(res.data);
      for (const ev of events) {
        if (!seenIds.has(ev.eventId)) {
          seenIds.add(ev.eventId);
          allEvents.push(ev);
        }
      }

      if (events.length < pageSize) break;
      if (totalNum !== undefined && allEvents.length >= totalNum) break;
    }

    if (allEvents.length > 0) {
      await this.cache.set(cacheKey, allEvents, 300);
      return { events: allEvents };
    }

    return { events: [], error: lastError || "No upcoming events returned by SportyBet" };
  }

  /**
   * Fetches full market list for a single SportyBet event when the summary feed lacks a specific line/market.
   */
  public async getEventMarkets(eventId: string): Promise<SportyBetMarket[]> {
    const cacheKey = `sportybet:event_markets:${this.country}:${eventId}`;
    const cached = await this.cache.get<SportyBetMarket[]>(cacheKey);
    if (cached) return cached;

    const path = `/api/${this.country}/factsCenter/event?eventId=${encodeURIComponent(eventId)}&productId=3`;
    const res = await this.requestJson<any>(path);
    const markets = Array.isArray(res.data?.data?.markets) ? res.data.data.markets : [];

    if (markets.length > 0) {
      await this.cache.set(cacheKey, markets, 180);
    }
    return markets;
  }

  /**
   * Submits matched selections to SportyBet orders/share and returns the generated shareCode.
   */
  private async createShareCode(
    items: Array<{
      eventId: string;
      marketId: string;
      outcomeId: string;
      specifier: string;
    }>
  ): Promise<{ shareCode: string | null; error?: string }> {
    const path = `/api/${this.country}/orders/share`;
    const selectionsPayload = items.map((i) => ({
      eventId: i.eventId,
      marketId: i.marketId,
      outcomeId: i.outcomeId,
      ...(i.specifier ? { specifier: i.specifier } : {}),
    }));

    const res = await this.requestJson<any>(path, {
      method: "POST",
      body: { selections: selectionsPayload },
    });

    if (!res.ok || !res.data) {
      return { shareCode: null, error: res.error || "SportyBet share endpoint failed" };
    }

    const bizCode = res.data?.bizCode;
    const shareCode =
      res.data?.data?.shareCode ||
      res.data?.data?.bookingCode ||
      res.data?.data?.code ||
      res.data?.shareCode ||
      null;

    if ((bizCode === undefined || bizCode === 10000 || bizCode === 0) && typeof shareCode === "string" && shareCode.trim()) {
      return { shareCode: shareCode.trim() };
    }

    return {
      shareCode: null,
      error: res.data?.message || `SportyBet share rejected (bizCode=${bizCode})`,
    };
  }

  /**
   * End-to-end SportyBet booking code generation from JollofTips Bet Builder selections.
   */
  public async generateBookingCode(
    selections: BetSelection[]
  ): Promise<SportyBetSlipGenerationResult> {
    const directWebUrl = this.getDirectWebUrl();

    if (!Array.isArray(selections) || selections.length === 0) {
      return {
        success: false,
        bookingCode: null,
        loadUrl: directWebUrl,
        directWebUrl,
        matchedLegs: [],
        unmatchedLegs: [],
        totalBookieOdds: 1.0,
        errorReason: "No selections provided.",
      };
    }

    const { events, error: catalogError } = await this.getUpcomingEvents();
    if (events.length === 0) {
      return {
        success: false,
        bookingCode: null,
        loadUrl: directWebUrl,
        directWebUrl,
        matchedLegs: [],
        unmatchedLegs: selections.map((s) => ({
          match: `${s.homeTeam} vs ${s.awayTeam}`,
          market: s.market,
          pick: s.pick,
          reason: catalogError || "SportyBet fixture catalog is currently unreachable.",
        })),
        totalBookieOdds: 1.0,
        errorReason: catalogError || "SportyBet fixture catalog is currently unreachable.",
      };
    }

    const matchedLegs: MatchedLegReport[] = [];
    const unmatchedLegs: UnmatchedLegReport[] = [];
    const shareItems: Array<{
      eventId: string;
      marketId: string;
      outcomeId: string;
      specifier: string;
    }> = [];

    for (const sel of selections) {
      const matchLabel = `${sel.homeTeam} vs ${sel.awayTeam}`;

      const target = parseSelectionTarget(sel.market, sel.pick);
      if (!target) {
        unmatchedLegs.push({
          match: matchLabel,
          market: sel.market,
          pick: sel.pick,
          reason: `Unsupported market '${sel.market} (${sel.pick})' for automated SportyBet booking.`,
        });
        continue;
      }

      const fixtureMatch = findBestFixtureMatch(
        {
          homeTeam: sel.homeTeam,
          awayTeam: sel.awayTeam,
          league: sel.league,
          country: sel.country,
          matchDate: sel.matchDate,
          kickoffUtc: sel.kickoffUtc,
        },
        events
      );

      if (!fixtureMatch) {
        unmatchedLegs.push({
          match: matchLabel,
          market: sel.market,
          pick: sel.pick,
          reason: "Fixture not found in SportyBet upcoming football catalog.",
        });
        continue;
      }

      const sbEvent = fixtureMatch.candidate;
      let resolved = resolveSportyBetMarketOutcome(sbEvent.markets || [], target);

      if (!resolved) {
        const fullMarkets = await this.getEventMarkets(sbEvent.eventId);
        resolved = resolveSportyBetMarketOutcome(fullMarkets, target);
      }

      if (!resolved) {
        unmatchedLegs.push({
          match: matchLabel,
          market: sel.market,
          pick: sel.pick,
          reason: `Market '${target.label}' is not currently open on SportyBet for ${sbEvent.homeTeamName} vs ${sbEvent.awayTeamName}.`,
        });
        continue;
      }

      shareItems.push({
        eventId: sbEvent.eventId,
        marketId: resolved.marketId,
        outcomeId: resolved.outcomeId,
        specifier: resolved.specifier,
      });

      matchedLegs.push({
        match: matchLabel,
        market: sel.market,
        pick: sel.pick,
        sportybetMatch: `${sbEvent.homeTeamName} vs ${sbEvent.awayTeamName}`,
        sportybetEventId: sbEvent.eventId,
        sportybetOdds: resolved.odds,
        matchScore: fixtureMatch.score,
      });
    }

    if (shareItems.length === 0) {
      return {
        success: false,
        bookingCode: null,
        loadUrl: directWebUrl,
        directWebUrl,
        matchedLegs: [],
        unmatchedLegs,
        totalBookieOdds: 1.0,
        errorReason:
          unmatchedLegs[0]?.reason || "No selections could be matched on SportyBet.",
      };
    }

    const shareRes = await this.createShareCode(shareItems);
    const totalBookieOdds = parseFloat(
      matchedLegs.reduce((acc, leg) => acc * (leg.sportybetOdds || 1), 1).toFixed(2)
    );

    if (!shareRes.shareCode) {
      return {
        success: false,
        bookingCode: null,
        loadUrl: directWebUrl,
        directWebUrl,
        matchedLegs,
        unmatchedLegs,
        totalBookieOdds,
        errorReason: shareRes.error || "SportyBet did not return a shareCode.",
      };
    }

    return {
      success: true,
      bookingCode: shareRes.shareCode,
      loadUrl: this.getLoadUrl(shareRes.shareCode),
      directWebUrl,
      matchedLegs,
      unmatchedLegs,
      totalBookieOdds,
    };
  }
}

export const sportyBetProvider = new SportyBetProvider();
