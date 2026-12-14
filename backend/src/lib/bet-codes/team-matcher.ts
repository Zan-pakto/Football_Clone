/**
 * Football team name normalization and fuzzy fixture matching
 * Used to align JollofTips predictions with bookmaker event catalogs (e.g. SportyBet, Bet9ja).
 */

export interface FixtureCandidate {
  eventId: string;
  homeTeamName: string;
  awayTeamName: string;
  tournamentName?: string;
  categoryName?: string;
  estimateStartTime?: number; // epoch ms
}

export interface SelectionMatchInput {
  homeTeam: string;
  awayTeam: string;
  league?: string;
  country?: string;
  matchDate?: string;
  kickoffUtc?: string | null;
}

export interface FixtureMatchResult<T extends FixtureCandidate = FixtureCandidate> {
  candidate: T;
  score: number;
  homeScore: number;
  awayScore: number;
  timeDiffHours?: number;
}

const CLUB_ALIAS_MAP: Record<string, string> = {
  "man utd": "manchester united",
  "man united": "manchester united",
  "man city": "manchester city",
  "spurs": "tottenham hotspur",
  "tottenham": "tottenham hotspur",
  "wolves": "wolverhampton wanderers",
  "wolverhampton": "wolverhampton wanderers",
  "west brom": "west bromwich albion",
  "brighton": "brighton hove albion",
  "nottm forest": "nottingham forest",
  "nott m forest": "nottingham forest",
  "sheff utd": "sheffield united",
  "sheff wed": "sheffield wednesday",
  "newcastle": "newcastle united",
  "leeds": "leeds united",
  "leicester": "leicester city",
  "psg": "paris saint germain",
  "paris sg": "paris saint germain",
  "inter milan": "inter",
  "internazionale": "inter",
  "fc internazionale": "inter",
  "ac milan": "milan",
  "atletico": "atletico madrid",
  "atl madrid": "atletico madrid",
  "atletico de madrid": "atletico madrid",
  "athletic bilbao": "athletic club",
  "real betis": "betis",
  "celta vigo": "celta",
  "bayern munich": "bayern munchen",
  "bayern": "bayern munchen",
  "bayer leverkusen": "leverkusen",
  "borussia dortmund": "dortmund",
  "bvb": "dortmund",
  "borussia mgladbach": "monchengladbach",
  "gladbach": "monchengladbach",
  "rb leipzig": "leipzig",
  "sporting cp": "sporting lisbon",
  "sporting": "sporting lisbon",
  "porto": "fc porto",
  "benfica": "sl benfica",
  "ajax": "afc ajax",
  "psv": "psv eindhoven",
  "az alkmaar": "az",
  "red star": "crvena zvezda",
  "qpr": "queens park rangers",
  "mk dons": "milton keynes dons",
};

const STRIP_TOKENS = new Set([
  "fc",
  "cf",
  "sc",
  "ac",
  "fk",
  "sk",
  "bk",
  "nk",
  "cd",
  "ud",
  "sd",
  "rc",
  "as",
  "ss",
  "us",
  "sv",
  "tsv",
  "vfb",
  "vfl",
  "fsv",
  "bsc",
  "tsg",
  "afc",
  "bfc",
  "ifk",
  "kv",
  "krc",
  "rsc",
  "ogc",
  "osc",
  "sl",
  "ca",
  "cd",
  "ec",
  "club",
  "deportivo",
  "real",
]);

/**
 * Strip diacritics, normalize punctuation, expand common abbreviations,
 * and return a clean canonical string for comparison.
 */
export function normalizeTeamName(rawName: string): string {
  if (!rawName) return "";

  let clean = rawName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`.]/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Standardize short words before alias lookup
  clean = clean
    .replace(/\butd\b/g, "united")
    .replace(/\bst\b/g, "saint")
    .replace(/\batl\b/g, "atletico")
    .replace(/\bmgladbach\b/g, "monchengladbach");

  if (CLUB_ALIAS_MAP[clean]) {
    return CLUB_ALIAS_MAP[clean];
  }

  // Strip common prefixes/suffixes (but keep at least 1 token)
  const rawTokens = clean.split(" ").filter(Boolean);
  const filteredTokens = rawTokens.filter((t) => !STRIP_TOKENS.has(t) && !/^\d{4}$/.test(t));
  const core = (filteredTokens.length > 0 ? filteredTokens : rawTokens).join(" ");

  return CLUB_ALIAS_MAP[core] || core;
}

/**
 * Standard Levenshtein edit distance between two strings.
 */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);

  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }

  return prev[b.length];
}

/**
 * Computes similarity in [0, 1] between two team names.
 */
export function computeTeamSimilarity(nameA: string, nameB: string): number {
  const a = normalizeTeamName(nameA);
  const b = normalizeTeamName(nameB);
  if (!a || !b) return 0;
  if (a === b) return 1.0;

  const tokensA = new Set(a.split(" ").filter((t) => t.length > 1));
  const tokensB = new Set(b.split(" ").filter((t) => t.length > 1));

  // Substring containment (e.g. "arsenal" vs "arsenal london", "brighton" vs "brighton hove albion")
  if (a.includes(b) || b.includes(a)) {
    const shorter = Math.min(a.length, b.length);
    const longer = Math.max(a.length, b.length);
    if (shorter >= 4) {
      return Math.min(0.95, 0.84 + (shorter / longer) * 0.12);
    }
  }

  // Token Dice overlap
  let overlap = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) {
      overlap++;
    } else {
      // Allow single-typo token match for long tokens
      for (const tb of tokensB) {
        if (t.length >= 5 && tb.length >= 5 && levenshteinDistance(t, tb) <= 1) {
          overlap += 0.85;
          break;
        }
      }
    }
  }

  const totalTokens = tokensA.size + tokensB.size;
  const tokenDice = totalTokens > 0 ? (2 * overlap) / totalTokens : 0;

  // Whole-string Levenshtein similarity
  const maxLen = Math.max(a.length, b.length);
  const editSim = maxLen > 0 ? 1 - levenshteinDistance(a, b) / maxLen : 0;

  // Blend token overlap and edit distance
  return Math.min(1, Math.max(tokenDice * 0.65 + editSim * 0.35, editSim));
}

/**
 * Parses an approximate kickoff timestamp (ms) from SelectionMatchInput if available.
 */
export function parseSelectionTimestamp(input: SelectionMatchInput): number | null {
  if (input.kickoffUtc) {
    const t = Date.parse(input.kickoffUtc);
    if (!Number.isNaN(t)) return t;
  }
  if (input.matchDate && /^\d{4}-\d{2}-\d{2}/.test(input.matchDate)) {
    const t = Date.parse(input.matchDate);
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

/**
 * Finds the best matching fixture from a bookmaker's event catalog.
 * Requires both home and away teams to match reliably so we never book the wrong match.
 */
export function findBestFixtureMatch<T extends FixtureCandidate>(
  selection: SelectionMatchInput,
  candidates: T[],
  options: { minTeamScore?: number; minCombinedScore?: number } = {}
): FixtureMatchResult<T> | null {
  const minTeamScore = options.minTeamScore ?? 0.56;
  const minCombinedScore = options.minCombinedScore ?? 0.68;

  const selTime = parseSelectionTimestamp(selection);
  let best: FixtureMatchResult<T> | null = null;

  for (const candidate of candidates) {
    const homeScore = computeTeamSimilarity(selection.homeTeam, candidate.homeTeamName);
    if (homeScore < minTeamScore) continue;

    const awayScore = computeTeamSimilarity(selection.awayTeam, candidate.awayTeamName);
    if (awayScore < minTeamScore) continue;

    let score = (homeScore + awayScore) / 2;
    let timeDiffHours: number | undefined;

    if (selTime !== null && typeof candidate.estimateStartTime === "number" && candidate.estimateStartTime > 0) {
      timeDiffHours = Math.abs(candidate.estimateStartTime - selTime) / 3600000;
      if (timeDiffHours <= 4) {
        score += 0.06;
      } else if (timeDiffHours > 30) {
        // Likely a different round/reverse fixture on a later date
        score -= 0.35;
      }
    }

    if (score >= minCombinedScore && (!best || score > best.score)) {
      best = {
        candidate,
        score: Math.min(1, parseFloat(score.toFixed(4))),
        homeScore: parseFloat(homeScore.toFixed(4)),
        awayScore: parseFloat(awayScore.toFixed(4)),
        timeDiffHours: timeDiffHours !== undefined ? parseFloat(timeDiffHours.toFixed(2)) : undefined,
      };
    }
  }

  return best;
}
